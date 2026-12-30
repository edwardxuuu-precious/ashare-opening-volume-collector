#!/usr/bin/env python3
"""Private ephemeral runner adapter; probe is read-only and source workers remain unchanged.

Run outside the repository with an OIDC-scoped S3 role. Workflow concurrency and
stopping the legacy EC2 writer are migration prerequisites: that older writer does
not participate in this adapter's lease. Never upload the temporary root as a
GitHub artifact. Public stdout contains counts/error types, never collector logs.
"""
from __future__ import annotations
import argparse
import contextlib
import fcntl
import gzip
import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / 'scripts'))
import cloud_worker as worker
from reconciliation import PRICE_REQUIRED_FROM, STATUS_EXPLANATION_REQUIRED_FROM, VERIFICATION_VERSION
from import_checkpoint_batch import strict_json, valid_date, record_disposition
from publisher_state import canonical, file_digest
from universe_cache import _market as market_for_code, validate_universe
from failure_status import publish_restore_failure_status

ARCHIVE_KEY = 'collector/checkpoint.tar.gz'
STATE_KEY = 'collector/actions-state.json'
LEASE_KEY = 'collector/actions-lease.json'
MAX_COMPRESSED = 512 * 1024 * 1024
MAX_EXPANDED = 2 * 1024 * 1024 * 1024
MAX_SNAPSHOTS = 4 * 1024 * 1024 * 1024
MAX_DATE_BYTES = 64 * 1024 * 1024
MAX_CHECKPOINT = 8 * 1024 * 1024
STATE_LIMITS = {'universe.json': 4*1024*1024, 'calendar.json': 2*1024*1024,
                'refresh-state.json': 32*1024*1024,
                'run-status.json': 2*1024*1024, 'daily-state.json': 192*1024*1024,
                'daily-attempts.jsonl': 128*1024*1024,
                'price-backfill-state.json': 2*1024*1024,
                'price-backfill-cache.json': 256*1024*1024}
CP_NAME = re.compile(r'checkpoint/([0-9]{6})\.json')
SHA = re.compile(r'[0-9a-f]{64}')
LEASE_GUARD_SECONDS = 180


class RestoreError(ValueError):
    pass


class LeaseBusy(RuntimeError):
    pass


class LeaseLost(RuntimeError):
    pass


class WorkerFailure(RuntimeError):
    """A child-process failure with only non-sensitive diagnostics exposed."""
    def __init__(self, public_type='WorkerProcessError', public_stage='unknown', exit_code=None):
        super().__init__(public_type)
        self.public_type = public_type
        self.public_stage = public_stage
        self.exit_code = exit_code


TRACE_FRAME = re.compile(r'^\s*File "[^"]*/([^/"]+)", line (\d+), in ([A-Za-z_][A-Za-z0-9_]*)\s*$')
TRACE_ERROR = re.compile(r'^([A-Za-z_][A-Za-z0-9_]*(?:Error|Exception))(?::|$)')


def worker_failure_summary(root):
    """Reduce a private traceback to exception type and source location only."""
    root = Path(root)
    public_type = 'WorkerProcessError'
    public_stage = 'unknown'
    private_log = root/'runner-private-error.log'
    if private_log.is_file() and not private_log.is_symlink():
        with private_log.open('rb') as stream:
            if private_log.stat().st_size > 1024*1024:
                stream.seek(-1024*1024, os.SEEK_END)
            lines = stream.read(1024*1024).decode('utf-8', errors='replace').splitlines()
        for line in lines:
            match = TRACE_FRAME.match(line)
            if match:
                public_stage = ':'.join(match.groups())
            match = TRACE_ERROR.match(line)
            if match:
                public_type = match.group(1)
    worker_log = root/'worker-private.log'
    if worker_log.is_file() and not worker_log.is_symlink():
        with worker_log.open('rb') as stream:
            if worker_log.stat().st_size > 128*1024:
                stream.seek(-128*1024, os.SEEK_END)
            lines = stream.read(128*1024).decode('utf-8', errors='replace').splitlines()
            for line in lines:
                match = TRACE_FRAME.match(line)
                if match:
                    public_stage = ':'.join(match.groups())
                match = TRACE_ERROR.match(line)
                if match:
                    public_type = match.group(1)
            for line in reversed(lines):
                try:
                    value = json.loads(line)
                except ValueError:
                    continue
                candidate = value.get('errorType') if isinstance(value, dict) else None
                if isinstance(candidate, str) and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]{0,63}', candidate):
                    public_type = candidate
                stage = value.get('stage') if isinstance(value, dict) else None
                if isinstance(stage, str) and re.fullmatch(r'[a-z_]{1,32}', stage):
                    public_stage = 'backfill:' + stage
                if candidate:
                    break
    return public_type, public_stage


def missing(exc):
    return (type(exc).__name__ == 'NoSuchKey' or
            getattr(exc, 'response', {}).get('Error', {}).get('Code') in ('NoSuchKey', '404', 'NotFound'))


def precondition(exc):
    return getattr(exc, 'response', {}).get('Error', {}).get('Code') in ('PreconditionFailed', '412', 'ConditionalRequestConflict', '409')


def private_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = path.with_suffix(path.suffix + '.tmp')
    with temp.open('wb') as output:
        os.chmod(temp, 0o600)
        output.write(canonical(value)); output.flush(); os.fsync(output.fileno())
    os.replace(temp, path)


def get_bytes(client, bucket, key, limit, optional=False):
    try:
        response = client.get_object(Bucket=bucket, Key=key)
    except Exception as exc:
        if optional and missing(exc):
            return None, None
        raise
    body = response['Body']
    try:
        if response.get('ContentLength', 0) > limit:
            raise RestoreError('Remote object exceeds size bound')
        raw = body.read(limit+1)
        if len(raw) > limit:
            raise RestoreError('Remote object exceeds size bound')
        return raw, response
    finally:
        body.close()


def download_archive(client, bucket, destination, expected_sha=None):
    response = client.get_object(Bucket=bucket, Key=ARCHIVE_KEY)
    body = response['Body']
    claimed = expected_sha or response.get('Metadata', {}).get('sha256')
    try:
        if not isinstance(claimed, str) or not SHA.fullmatch(claimed.lower()):
            raise RestoreError('Checkpoint SHA256 metadata or explicit expected SHA is required')
        if response.get('ContentLength', 0) > MAX_COMPRESSED:
            raise RestoreError('Compressed checkpoint exceeds bound')
        digest = hashlib.sha256(); size = 0
        with Path(destination).open('wb') as output:
            os.chmod(destination, 0o600)
            while True:
                chunk = body.read(1024*1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_COMPRESSED:
                    raise RestoreError('Compressed checkpoint exceeds bound')
                digest.update(chunk); output.write(chunk)
        actual = digest.hexdigest()
        if actual != claimed.lower():
            raise RestoreError('Checkpoint SHA256 mismatch')
        return {'sha256':actual, 'bytes':size, 'versionId':response.get('VersionId')}
    finally:
        body.close()


class BoundedGzip:
    """Bound extended-header reads too; tarfile must not allocate a malicious PAX size."""
    def __init__(self, path):
        self.stream = gzip.open(path, 'rb')
    def read(self, size):
        if size < 0 or size > MAX_CHECKPOINT or self.tell()+size > MAX_EXPANDED:
            raise RestoreError('Unbounded decompressed read')
        return self.stream.read(size)
    def tell(self):
        return self.stream.tell()
    def seek(self, offset, whence=0):
        if whence != 0 or not 0 <= offset <= MAX_EXPANDED:
            raise RestoreError('Unbounded archive seek')
        return self.stream.seek(offset)
    def close(self):
        self.stream.close()


def unpack_archive(archive, destination):
    destination = Path(destination)
    seen = set(); expanded = 0; checkpoint_count = 0
    source = BoundedGzip(archive)
    try:
        with tarfile.open(fileobj=source, mode='r:') as bundle:
            for member in bundle:
                name = member.name
                if member.isdir() and name in ('checkpoint', 'checkpoint/'):
                    name = 'checkpoint'
                    limit = 0
                else:
                    match = CP_NAME.fullmatch(name)
                    limit = MAX_CHECKPOINT if match else STATE_LIMITS.get(name)
                    if limit is None or member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE) or member.issparse():
                        raise RestoreError('Unexpected archive member or member type')
                    if match:
                        checkpoint_count += 1
                # Harmless timestamps from older tarfile.add archives are ignored.
                if set(member.pax_headers)-{'mtime','atime','ctime'}:
                    raise RestoreError('Unsupported archive extended header')
                if name in seen:
                    raise RestoreError('Duplicate archive member')
                seen.add(name); expanded += member.size
                if len(seen) > 10010 or member.size < 0 or member.size > limit or expanded > MAX_EXPANDED:
                    raise RestoreError('Expanded archive exceeds bounds')
                if member.isdir():
                    (destination/'checkpoint').mkdir(mode=0o700, exist_ok=True)
                    continue
                target = destination/name
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                stream = bundle.extractfile(member)
                if stream is None:
                    raise RestoreError('Archive member body missing')
                remaining = member.size
                with target.open('xb') as output:
                    os.chmod(target, 0o600)
                    while remaining:
                        chunk = stream.read(min(1024*1024, remaining))
                        if not chunk:
                            raise RestoreError('Truncated archive member')
                        remaining -= len(chunk); output.write(chunk)
                stream.close()
    finally:
        source.close()
    if not {'universe.json','calendar.json'} <= seen:
        raise RestoreError('Checkpoint requires its universe and calendar')
    return dict(checkpointCount=checkpoint_count, expandedBytes=expanded, memberCount=len(seen))


def validate_dates(values, *, allow_empty=True):
    if not isinstance(values, list) or len(values) > 186 or len(values) != len(set(values)) or (not values and not allow_empty):
        raise RestoreError('Invalid frozen date list')
    return [valid_date(day) for day in values]


def validate_tree(out, minimum_universe=1000):
    catalog = validate_universe(strict_json((out/'universe.json').read_bytes()), minimum_count=minimum_universe)
    universe = {row['code'] for row in catalog['rows']}
    calendar = strict_json((out/'calendar.json').read_bytes())
    valid_date(calendar.get('calendarAsOf'))
    dates = validate_dates(calendar.get('tradingDates', []))
    legacy_rows = 0
    archived_dates = {}
    for path in sorted((out/'checkpoint').glob('*.json')):
        record = strict_json(path.read_bytes())
        code = path.stem
        if not CP_NAME.fullmatch('checkpoint/'+path.name) or not isinstance(record, dict) or record.get('code') != code:
            raise RestoreError('Checkpoint identity differs from filename')
        expected_market = market_for_code(code)
        if record.get('fetchStatus') not in ('ok','error','pending') or not isinstance(record.get('days'), dict) or not record['days']:
            raise RestoreError('Checkpoint status/days are invalid')
        for row in (record, *record['days'].values()):
            if isinstance(row, dict) and 'market' in row and row['market'] != expected_market:
                raise RestoreError('Checkpoint market differs from its code')
        # Unlike a supplementary import, restoring a backup preserves real failed attempts.
        # A SHA-bound archive can retain checkpoints after its current-list snapshot
        # changes. Validate each archived identity independently; this singleton is
        # only a content-validation scope, never a current collection membership.
        candidate = dict(record, fetchStatus='ok', fetchedOn=record.get('fetchedOn', calendar['calendarAsOf']))
        record_disposition(candidate, code, {code}, [],
                           allowed_versions={2, VERIFICATION_VERSION})
        if code not in universe:
            archived_dates[code] = set(record['days'])
        changed = 0
        for row in record['days'].values():
            if row.get('verificationVersion') == 2:
                row['verificationVersion'] = VERIFICATION_VERSION
                changed += 1
        if changed:
            private_json(path, record)
            legacy_rows += changed
    for name in ('run-status.json', 'daily-state.json'):
        path = out/name
        if not path.exists():
            continue
        value = strict_json(path.read_bytes())
        if not isinstance(value, dict):
            raise RestoreError('Invalid checkpoint state object')
        if 'dates' in value:
            validate_dates(value['dates'])
        if name == 'daily-state.json':
            if value.get('version') != 1 or not isinstance(value.get('pending'), dict) or not isinstance(value.get('attempts'), dict):
                raise RestoreError('Unsupported daily state')
            allowed = set(value['dates'])
            for code, pending in value['pending'].items():
                pending_dates = set(validate_dates(pending))
                if not pending_dates <= allowed:
                    raise RestoreError('Unknown pending stock/date')
                # Preserve a frozen historical queue only for exact stock-days
                # already present in a strictly validated archived checkpoint.
                # Daily collection rebuilds its dispatch state from the current
                # catalog, so this does not grant membership to new collection.
                if code not in universe and (code not in archived_dates or not pending_dates <= archived_dates[code]):
                    raise RestoreError('Unknown historical pending stock/date')
    journal = out/'daily-attempts.jsonl'
    if journal.exists():
        with journal.open('rb') as stream:
            for line in stream:
                if len(line) > 128*1024:
                    raise RestoreError('Journal line exceeds bound')
                try:
                    event = strict_json(line)
                except ValueError:
                    if not line.endswith(b'\n'):
                        continue  # The existing replay code ignores an interrupted final append.
                    raise
                if event.get('code') not in universe or event.get('provider') not in ('primary','bao'):
                    raise RestoreError('Invalid attempt journal')
                validate_dates(event.get('dates'))
                cycle = event.get('cycle')
                if isinstance(cycle,str) and re.fullmatch(r'review:\d{4}-\d{2}-\d{2}:[A-Za-z0-9_-]{1,64}',cycle):
                    valid_date(cycle.split(':')[1])
                else: valid_date(cycle)
    price_cache = out/'price-backfill-cache.json'
    price_state = out/'price-backfill-state.json'
    if price_cache.exists():
        import backfill_quotes
        backfill_quotes.validate_cache(strict_json(price_cache.read_bytes()))
    if price_state.exists():
        import backfill_quotes
        backfill_quotes.validate_state(strict_json(price_state.read_bytes()))
    return catalog, calendar, legacy_rows


def upgrade_restored_payload(payload):
    """Upgrade only the validated v2 core marker for an actively collected date."""
    changed = 0
    for row in payload['rows']:
        version = row.get('verificationVersion')
        if version == 2:
            row['verificationVersion'] = VERIFICATION_VERSION
            changed += 1
        elif version != VERIFICATION_VERSION:
            raise RestoreError('Unsupported saved verification version')
    return changed


def validate_worker_state(value):
    if not isinstance(value, dict):
        raise RestoreError('Invalid worker state')
    validate_dates(value.get('dates', []))
    if 'historyTraversalCompleted' in value and type(value['historyTraversalCompleted']) is not bool:
        raise RestoreError('Invalid history completion marker')
    for key in ('completedStocks','totalStocks'):
        if key in value and (type(value[key]) is not int or not 0 <= value[key] <= 10000):
            raise RestoreError('Invalid progress count')
    return value


def merge_manifest_summaries(cache, entries, eligible_dates):
    """Discover saved gaps before selecting a snapshot; metadata never proves a suspension."""
    targets = cache.setdefault('targets', {})
    counts = ('total', 'universeTotal', 'valid', 'missing', 'unverified', 'suspended',
              'priceAvailable', 'priceNoTrade', 'priceMissing',
              'specialStatusExplained', 'specialStatusUnexplained')
    coverage = ('priceAvailable', 'priceNoTrade', 'priceMissing', 'priceDataComplete',
                'specialStatusExplained', 'specialStatusUnexplained', 'statusExplanationComplete')
    for entry in entries:
        day = entry['date']
        if day not in eligible_dates:
            continue
        for key in counts:
            if key in entry and (type(entry[key]) is not int or entry[key] < 0):
                raise RestoreError('Invalid manifest coverage count')
        for key in ('priceDataComplete', 'statusExplanationComplete'):
            if key in entry and type(entry[key]) is not bool:
                raise RestoreError('Invalid manifest coverage marker')
        summary = targets.setdefault(day, {}).setdefault('summary', {})
        # Preserve scheduling/attempt evidence that the published manifest does not contain.
        summary.update({key: entry[key] for key in coverage if key in entry})
        if entry.get('priceMissing', 0) and summary.get('automaticActionableCount') == 0:
            # A newer price gap is independent of a held explanation.
            summary['automaticActionableCount'] = entry['priceMissing']
        if 'total' not in entry:
            if entry.get('status') == 'partial':
                summary['dataComplete'] = False
            continue
        total = entry['total']
        universe = entry.get('universeTotal', total)
        if universe < total:
            raise RestoreError('Manifest universe is smaller than saved rows')
        missing = entry.get('missing', 0) + entry.get('unverified', 0) + universe - total
        suspended = entry.get('suspended', 0)
        explanation_gap = (entry.get('specialStatusUnexplained', 0)
                           if day >= STATUS_EXPLANATION_REQUIRED_FROM else 0)
        gap = missing + explanation_gap
        if gap:
            summary.update(dataComplete=False, pendingCount=max(gap, summary.get('pendingCount', 0)))
        elif (all(key in entry for key in ('valid', 'missing', 'unverified', 'suspended')) and
              entry['valid'] + suspended == universe):
            # A cache may carry a stricter unresolved finding than the manifest.
            # Suspensions require exact-day row evidence in the selected worker.
            if summary.get('dataComplete') is not False and (not suspended or summary.get('dataComplete') is True):
                summary.update(dataComplete=True, pendingCount=0)
            elif suspended and 'dataComplete' not in summary:
                summary['dataComplete'] = False
        elif entry.get('status') == 'partial':
            summary['dataComplete'] = False


def restore(client, bucket, root, expected_sha=None, *, minimum_universe=1000, review_dates=None,
            phase=None, target_date=None, backfill_range=None):
    """Validate the entire private staging tree before installing into an empty temporary root."""
    root = Path(root)
    if root.is_symlink() or any((root/name).exists() or (root/name).is_symlink() for name in ('data','worker-state.json','publisher-state.json')):
        raise RestoreError('Restore requires an empty, non-symlink runner root')
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(prefix='.actions-restore-', dir=root.parent) as temporary:
        stage = Path(temporary); data = stage/'data'; data.mkdir(mode=0o700)
        archive = stage/'checkpoint.tar.gz'
        source = download_archive(client, bucket, archive, expected_sha)
        report = unpack_archive(archive, data)
        catalog, calendar, legacy_rows = validate_tree(data, minimum_universe)
        raw, _ = get_bytes(client, bucket, 'data/manifest.json', 4*1024*1024)
        manifest = strict_json(raw)
        if not isinstance(manifest, dict) or not isinstance(manifest.get('dates'), list) or len(manifest['dates']) > 10000:
            raise RestoreError('Invalid private manifest')
        seen = set()
        for entry in manifest['dates']:
            day = valid_date(entry.get('date'))
            if day in seen or entry.get('file') != day+'.json':
                raise RestoreError('Duplicate or unsafe manifest date')
            seen.add(day)
        start = worker.six_month_start(worker.now()[:10])
        target_set = None
        selected = None
        if phase:
            from refresh_worker import validate_cache
            from scripts.daily_state import exchange_dates
            from scripts.refresh import select_target
            from zoneinfo import ZoneInfo
            remote_cache, _ = get_bytes(client, bucket, 'collector/refresh-state.json', 32*1024*1024, optional=True)
            if remote_cache:
                value = validate_cache(strict_json(remote_cache))
                local = strict_json((data/'refresh-state.json').read_bytes()) if (data/'refresh-state.json').exists() else {}
                if value.get('updatedAt', '') >= local.get('updatedAt', ''):
                    private_json(data/'refresh-state.json', value)
            current_cache = (strict_json((data/'refresh-state.json').read_bytes())
                             if (data/'refresh-state.json').exists() else dict(version=1, targets={}))
            legacy = strict_json((data/'daily-state.json').read_bytes()) if (data/'daily-state.json').exists() else {}
            available_dates = exchange_dates(calendar.get('calendarDates', calendar['tradingDates']))
            eligible_dates = {day for day in available_dates if day >= start or day == target_date}
            merge_manifest_summaries(current_cache, manifest['dates'], eligible_dates)
            validate_cache(current_cache)
            private_json(data/'refresh-state.json', current_cache)
            selected = select_target(phase, target_date, eligible_dates,
                                     current_cache, legacy, datetime.now(ZoneInfo('Asia/Shanghai')))
            target_set = {selected} if selected else set()
        entries = []; snapshot_bytes = 0
        review_set = set(validate_dates(review_dates,allow_empty=False)) if review_dates is not None else None
        for entry in manifest['dates']:
            day = entry['date']
            if target_set is not None and day not in target_set:
                continue
            if backfill_range is not None:
                if not backfill_range[0] <= day <= backfill_range[1]:
                    continue
            elif target_set is None and ((day not in review_set) if review_set is not None else (day < start)):
                continue
            payload_raw, response = get_bytes(client, bucket, 'data/'+entry['file'], MAX_DATE_BYTES)
            snapshot_bytes += len(payload_raw)
            if snapshot_bytes > MAX_SNAPSHOTS:
                raise RestoreError('Snapshots exceed restore bound')
            claimed = response.get('Metadata', {}).get('sha256')
            if claimed and hashlib.sha256(payload_raw).hexdigest() != claimed:
                raise RestoreError('Private date hash mismatch')
            payload = worker.validate_day(strict_json(payload_raw), day)
            if target_set is not None:
                upgraded = upgrade_restored_payload(payload)
                legacy_rows += upgraded
                if upgraded:
                    payload_raw = canonical(payload)
            if payload.get('generatedAt') != entry.get('generatedAt'):
                raise RestoreError('Private date generation differs from manifest')
            (data/entry['file']).write_bytes(payload_raw); os.chmod(data/entry['file'], 0o600)
            entries.append(entry)
        if review_set is not None and review_set != {entry['date'] for entry in entries}:
            raise RestoreError('Review date missing from private saved catalog')
        private_json(data/'manifest.json', dict(manifest, dates=entries))
        state_raw, _ = get_bytes(client, bucket, STATE_KEY, 8*1024*1024, optional=True)
        state = strict_json(state_raw) if state_raw is not None else {}
        bound = state.get('version') == 1 and state.get('bucket') == bucket and state.get('checkpointSha256') == source['sha256']
        if bound:
            current = validate_worker_state(state.get('workerState'))
            publisher = state.get('publisherState')
            if not isinstance(publisher, dict) or publisher.get('version') != 1 or publisher.get('bucket') != bucket or not isinstance(publisher.get('receipts'), dict):
                raise RestoreError('Invalid publisher receipts')
            for key, receipt in publisher['receipts'].items():
                if not key.startswith(('data/', 'collector/')) or not isinstance(receipt, dict) or not SHA.fullmatch(receipt.get('sha256', '')):
                    raise RestoreError('Invalid publisher receipt')
            private_json(stage/'publisher-state.json', publisher)
        else:
            status_raw, _ = get_bytes(client, bucket, 'data/collection-status.json', 2*1024*1024, optional=True)
            current = validate_worker_state(strict_json(status_raw)) if status_raw else dict(historyTraversalCompleted=False, dates=dates_from_report(data, calendar))
        private_json(stage/'worker-state.json', current)
        report.update(archiveSha256=source['sha256'], archiveVersionId=source['versionId'], compressedBytes=source['bytes'],
                      restoredDates=len(entries), archivedDates=len(seen)-len(entries), snapshotBytes=snapshot_bytes, universeTotal=catalog['total'], boundRunnerState=bound,
                      sourceManifestDates=len(seen), selectedTargetDate=selected)
        report['legacyVerificationRows'] = legacy_rows
        private_json(stage/'restore-report.json', report)
        installed = []
        try:
            for name in ('data','worker-state.json','publisher-state.json','restore-report.json'):
                if (stage/name).exists():
                    if (root/name).exists() or (root/name).is_symlink():
                        raise RestoreError('Restore destination appeared during staging')
                    os.replace(stage/name, root/name); installed.append(root/name)
        except Exception:
            for path in reversed(installed):
                shutil.rmtree(path) if path.is_dir() else path.unlink()
            raise
        return report


def dates_from_report(data, calendar):
    path = data/'run-status.json'
    report = strict_json(path.read_bytes()) if path.exists() else {}
    return validate_dates(report.get('dates', calendar['tradingDates']))


class Lease:
    def __init__(self, client, bucket, owner=None, expires=None):
        self.client, self.bucket = client, bucket
        self.owner = owner or uuid.uuid4().hex
        self.expires = expires
        self.etag = None

    def read(self):
        raw, response = get_bytes(self.client, self.bucket, LEASE_KEY, 8192, optional=True)
        if raw is None:
            return None, None
        value = strict_json(raw)
        if not isinstance(value, dict) or not isinstance(value.get('owner'), str) or type(value.get('expiresAt')) not in (int,float) or not math.isfinite(value['expiresAt']):
            raise LeaseLost('Invalid existing lease')
        if not response.get('ETag'):
            raise LeaseLost('Lease ETag is required')
        return value, response['ETag']

    def acquire(self, ttl_seconds):
        self.expires = time.time()+ttl_seconds
        value, etag = self.read()
        if value is not None and value['expiresAt'] > time.time():
            raise LeaseBusy('Another runner owns the private lease')
        condition = {'IfMatch':etag} if value is not None else {'IfNoneMatch':'*'}
        try:
            response = self.client.put_object(Bucket=self.bucket, Key=LEASE_KEY,
                Body=canonical(dict(version=1,owner=self.owner,expiresAt=self.expires)),
                ContentType='application/json', ServerSideEncryption='AES256', **condition)
        except Exception as exc:
            if precondition(exc):raise LeaseBusy('Concurrent runner acquired lease') from exc
            raise
        self.etag = response.get('ETag')
        self.check()
        return self

    def check(self):
        value, etag = self.read()
        if value is None or value['owner'] != self.owner or value['expiresAt']-time.time() <= LEASE_GUARD_SECONDS:
            raise LeaseLost('Runner no longer owns a safe publication window')
        self.etag, self.expires = etag, value['expiresAt']

    def release(self):
        value, etag = self.read()
        if value is None or value['owner'] != self.owner:
            return False
        try:
            self.client.delete_object(Bucket=self.bucket, Key=LEASE_KEY, IfMatch=etag)
            return True
        except Exception as exc:
            if precondition(exc):return False
            raise


class LeasedClient:
    def __init__(self, client, lease):
        self.client, self.lease = client, lease
    def __getattr__(self, name):
        return getattr(self.client, name)
    def put_object(self, **kwargs):
        self.lease.check(); return self.client.put_object(**kwargs)
    def delete_object(self, **kwargs):
        self.lease.check(); return self.client.delete_object(**kwargs)
    def upload_file(self, path, bucket, key, **kwargs):
        self.lease.check()
        from boto3.s3.transfer import TransferConfig
        last = [0.0]
        def progress(_):
            if self.lease.expires-time.time() <= LEASE_GUARD_SECONDS:
                raise LeaseLost('Upload exceeded the lease safety window')
            if time.monotonic()-last[0] > 30:
                self.lease.check(); last[0] = time.monotonic()
        return self.client.upload_file(path, bucket, key, Callback=progress,
            Config=TransferConfig(use_threads=False), **kwargs)


def create_client(region):
    import boto3
    from botocore.config import Config
    return boto3.client('s3', region_name=region,
        config=Config(connect_timeout=10,read_timeout=30,retries={'total_max_attempts':2}))


def save_actions_state(client, bucket, root):
    root = Path(root)
    archive = root/'checkpoint.tar.gz'
    # Read the successful receipt rather than trusting an archive left by an interrupted upload.
    publisher = strict_json((root/'publisher-state.json').read_bytes())
    receipt = publisher.get('receipts', {}).get(ARCHIVE_KEY)
    if not receipt or not SHA.fullmatch(receipt.get('sha256', '')):
        raise RestoreError('No acknowledged private checkpoint receipt')
    if archive.exists() and file_digest(archive) != receipt['sha256']:
        raise RestoreError('Checkpoint archive differs from acknowledged receipt')
    state = validate_worker_state(strict_json((root/'worker-state.json').read_bytes()))
    client.put_object(Bucket=bucket,Key=STATE_KEY,Body=canonical(dict(version=1,bucket=bucket,
        checkpointSha256=receipt['sha256'],workerState=state,publisherState=publisher)),
        ContentType='application/json',ServerSideEncryption='AES256')


def execute_worker(args, client):
    lease = Lease(client, args.bucket, args.lease_owner)
    lease.check()
    publisher = worker.Publisher(LeasedClient(client, lease), args.bucket, Path(args.root)/'data')
    if getattr(args, 'phase', None):
        from refresh_worker import run as refresh_run
        return refresh_run(args, publisher)
    if args.mode == 'price_backfill':
        import backfill_quotes
        out = Path(args.root)/'data'
        entries = strict_json((out/'manifest.json').read_bytes()).get('dates', [])
        publisher.allowed_review_dates = {entry['date'] for entry in entries}
        options = SimpleNamespace(
            out=str(out), cache=str(out/'price-backfill-cache.json'),
            backfill_id=args.backfill_id, from_date=args.backfill_from,
            to_date=args.backfill_to, batch_size=args.backfill_batch_size,
            workers=8, interval=.35, cutoff='23:50', lookback=14,
            retries=2, save_every=200, force=False,
        )
        backfill_quotes.STOP = False
        previous_handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
        def stop_backfill(*_):
            backfill_quotes.STOP = True
        for sig in previous_handlers:
            signal.signal(sig, stop_backfill)
        try:
            result = backfill_quotes.run(options)
        finally:
            for sig, handler in previous_handlers.items():
                signal.signal(sig, handler)
        publisher.publish(all_dates=True)
        publisher.save_checkpoint()
        backfill_quotes.validate_state(strict_json((out/'price-backfill-state.json').read_bytes()))
        return result
    previous = validate_worker_state(strict_json((Path(args.root)/'worker-state.json').read_bytes()))
    if args.mode == 'daily' and not previous.get('historyTraversalCompleted'):
        raise RuntimeError('Historical traversal must finish before daily mode')
    if args.mode == 'history' and previous.get('historyTraversalCompleted'):
        return 0
    # cloud_worker.run has no EC2/systemd dependency; no shutdown commands are invoked.
    started = time.monotonic()
    options = SimpleNamespace(root=args.root,bucket=args.bucket,region=args.region,
        max_hours=max(.01,(args.max_minutes-10)/60),publish_seconds=30,resume_attempted=True,
        retry_current_day=True,
        review_id=getattr(args,'review_id',None),review_as_of=getattr(args,'review_as_of',None),
        review_dates=getattr(args,'review_dates',None))
    if args.mode == 'review':
        publisher.allowed_review_dates=set(options.review_dates)
        publisher.protected_review_out=Path(args.root)/'review-originals'
    original_observation = worker.write_observation
    def actions_observation(root, status, report, began, active_publisher):
        # The existing EC2 observation uses host uptime and an EC2 hourly rate.
        # Neither is a valid Actions charge; keep usage measurements without inventing a bill.
        observation = original_observation(root,status,report,began,None)
        observation.update(runnerEnvironment='github_actions',observedBootSeconds=None,
            estimatedComputeAndIpv4Usd=None,computeAndIpv4HourlyRateUsd=None,
            estimateScope='runner_runtime_only',estimateExcludes='S3 and possible Actions quota charges',
            publication=dict(active_publisher.metrics) if active_publisher else {})
        safe_id = re.sub(r'[^a-zA-Z0-9._-]','-',status['id'])
        relative = observation['runDate']+'/'+safe_id+'.json'
        private_json(Path(root)/'observations'/relative,observation)
        if active_publisher:
            active_publisher.put_json('collector/observations/'+relative,observation)
        return observation
    worker.write_observation = actions_observation
    try:
        result = worker.run(options, publisher=publisher)
        state_path = Path(args.root)/'worker-state.json'
        calendar_path = Path(args.root)/'data/calendar.json'
        if args.mode != 'review' and result == 0 and state_path.exists() and calendar_path.exists():
            current = strict_json(state_path.read_bytes())
            calendar = strict_json(calendar_path.read_bytes())
            remaining = options.max_hours-(time.monotonic()-started)/3600
            if worker.needs_latest_followup(current,calendar) and remaining > 0:
                options.max_hours = remaining
                result = worker.run(options,publisher=publisher)
        return result
    finally:
        worker.write_observation = original_observation


def spawn_worker(args, log, *, popen=subprocess.Popen):
    command = [sys.executable,str(Path(__file__).resolve()),'--internal-worker','--mode',args.mode,
        '--bucket',args.bucket,'--root',str(args.root),'--region',args.region,
        '--max-minutes',str(args.max_minutes),'--lease-owner',args.lease_owner]
    if getattr(args, 'phase', None):
        command += ['--phase', args.phase]
        if getattr(args, 'target_date', None): command += ['--target-date', args.target_date]
    if args.mode == 'review':
        command += ['--review-id',args.review_id,'--review-as-of',args.review_as_of,
                    '--review-dates',','.join(args.review_dates)]
    if args.mode == 'price_backfill':
        command += ['--backfill-id',args.backfill_id,'--backfill-from',args.backfill_from,
                    '--backfill-to',args.backfill_to,'--backfill-batch-size',str(args.backfill_batch_size)]
    process = popen(command, stdout=log, stderr=subprocess.STDOUT, start_new_session=True, cwd=HERE.parent)
    timed_out = False
    try:
        result = process.wait(timeout=args.max_minutes*60)
    except (subprocess.TimeoutExpired, KeyboardInterrupt):
        timed_out = True
        os.killpg(process.pid, signal.SIGTERM)
        try:result=process.wait(timeout=90)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL); result=process.wait(timeout=30)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL); process.wait(timeout=30)
    return result, timed_out


def run(args, client, *, executor=spawn_worker, minimum_universe=1000):
    started = time.monotonic()
    root = Path(args.root)
    if root.is_symlink() or root.resolve().is_relative_to(HERE.parents[1]):
        raise RestoreError('Runner root must be outside the checked-out repository')
    if args.mode == 'auto' and getattr(args, 'phase', None) and not getattr(args, 'target_date', None):
        from scripts.refresh import in_collection_window
        if not in_collection_window(args.phase, datetime.fromisoformat(worker.now())):
            # A delayed backup cron must not download the archive or take a lease.
            return dict(mode=args.mode, status='no_work', outcome='no_work', noOp=True,
                        phase=args.phase, targetDate=None, exitReason='outside_collection_window',
                        workStarted=False, restoredDates=0, restoredCheckpoints=0)
    root.mkdir(parents=True,exist_ok=True,mode=0o700)
    lock_path = root/'.worker.lock'
    fd = os.open(lock_path,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:raise LeaseBusy('Local runner is already active')
        lease = None
        primary_failure = False
        try:
            if args.mode != 'probe':
                lease = Lease(client,args.bucket).acquire(args.max_minutes*60+15*60)
            backfill_range = ((args.backfill_from, args.backfill_to)
                              if args.mode == 'price_backfill' else None)
            try:
                report = restore(client,args.bucket,root,getattr(args,'expected_checkpoint_sha256',None),minimum_universe=minimum_universe,
                    review_dates=getattr(args,'review_dates',None) if args.mode == 'review' else None,
                    phase=getattr(args,'phase',None),target_date=getattr(args,'target_date',None),
                    backfill_range=backfill_range)
            except ValueError as exc:
                if lease is not None:
                    publish_restore_failure_status(LeasedClient(client, lease), args.bucket,
                        mode=args.mode, stage='restore', error_type='RestoreError',
                        updated_at=worker.now())
                if not isinstance(exc, RestoreError):
                    raise RestoreError('Checkpoint validation failed during restore') from exc
                raise
            result = dict(mode=args.mode,restoredCheckpoints=report['checkpointCount'],restoredDates=report['restoredDates'])
            if args.mode == 'probe':
                return dict(result,status='validated',outcome='validated',upstreamRequests=0,productionWrites=0)
            if getattr(args, 'phase', None) and report['selectedTargetDate'] is None:
                # No snapshot was selected. Do not let a later worker select an
                # out-of-window or newly due date that was never restored.
                # Leave the published incomplete-data status untouched.
                return dict(result, status='no_work', outcome='no_work', noOp=True,
                            phase=args.phase, targetDate=None, exitReason='no_due_target',
                            workStarted=False)
            if args.mode == 'review':
                originals=root/'review-originals'
                originals.mkdir(mode=0o700)
                for day in args.review_dates:
                    os.link(root/'data'/(day+'.json'),originals/(day+'.json'))
            state = strict_json((root/'worker-state.json').read_bytes())
            if args.mode == 'daily' and not state.get('historyTraversalCompleted'):
                raise RuntimeError('History is unfinished; run history mode first')
            if args.mode == 'history' and state.get('historyTraversalCompleted'):
                return dict(result,status='no_work',outcome='no_work',historyTraversalCompleted=True)
            remaining = args.max_minutes-(time.monotonic()-started)/60
            if remaining <= 10.1:
                return dict(result,status='paused',outcome='incomplete_checkpointed',
                            phase=getattr(args, 'phase', None),targetDate=getattr(args, 'target_date', None),
                            budgetExhausted=True,checkpointSaved=True,expectedPause=True,workStarted=False)
            options = SimpleNamespace(**dict(vars(args),lease_owner=lease.owner,max_minutes=remaining))
            if getattr(args, 'phase', None) and report.get('selectedTargetDate'):
                # Bind the worker to the single snapshot selected from the full catalog.
                options.target_date = report['selectedTargetDate']
            log_path = root/'worker-private.log'
            with log_path.open('w') as log:
                os.chmod(log_path,0o600)
                backfill_state = root/'data/price-backfill-state.json'
                backfill_before = (file_digest(backfill_state)
                                   if args.mode == 'price_backfill' and backfill_state.exists() else None)
                exit_code,timed_out = executor(options,log)
            if (args.mode == 'price_backfill' and exit_code != 0 and not timed_out
                    and (not backfill_state.exists() or file_digest(backfill_state) == backfill_before)):
                # A hard failure before the first recoverable backfill state must not
                # republish the restored daily-collector status or mask the real stage
                # with a later FileNotFoundError.
                public_type, public_stage = worker_failure_summary(root)
                raise WorkerFailure(public_type, public_stage, exit_code)
            guarded = LeasedClient(client,lease)
            publisher = worker.Publisher(guarded,args.bucket,root/'data')
            if args.mode == 'price_backfill':
                # Historical quote backfill has its own state file. It must never replace
                # the daily collector state or the public collection-status banner.
                import backfill_quotes
                state = backfill_quotes.validate_state(strict_json(backfill_state.read_bytes()))
                if timed_out:
                    publisher.save_checkpoint()
                receipts = (strict_json((root/'publisher-state.json').read_bytes()).get('receipts', {})
                            if (root/'publisher-state.json').exists() else {})
                if ARCHIVE_KEY not in receipts:
                    publisher.save_checkpoint()
                save_actions_state(guarded,args.bucket,root)
                completed = bool(state.get('completed') and exit_code == 0 and not timed_out)
                return dict(result,status='completed' if completed else 'paused',
                    outcome='completed' if completed else 'incomplete_checkpointed',
                    phase='price_backfill',checkpointSaved=True,exitReason=state.get('exitReason'),
                    publishedAt=state.get('updatedAt'),priceBackfillId=state.get('backfillId'),
                    priceBackfillCompleted=state.get('completed'),
                    priceBackfillSelectedDates=state.get('selectedDates'),
                    priceBackfillRemainingDates=len(state.get('remainingDates',[])),
                    workerExitCode=exit_code,budgetExhausted=timed_out)
            current = validate_worker_state(strict_json((root/'worker-state.json').read_bytes()))
            if (getattr(args, 'phase', None) and exit_code == 0 and not timed_out
                    and current.get('outcome') == 'no_work' and current.get('noOp') is True
                    and current.get('workStarted') is False and current.get('targetDate') is None
                    and 'dataComplete' not in current and 'openingComplete' not in current):
                # The window may have closed during restore. Keep published state intact.
                return dict(result, status='no_work', outcome='no_work', noOp=True, workStarted=False,
                            phase=args.phase, targetDate=None, exitReason='no_work', workerExitCode=exit_code)
            expected_pause = bool(timed_out or (exit_code != 0 and not current.get('error')
                and current.get('exitReason') in ('interrupted','cutoff','runner_budget_exhausted')))
            if timed_out or exit_code != 0:
                # Children are gone before the coordinator makes its emergency private backup.
                for path in (root/'data/checkpoint').glob('*.json.tmp'):
                    if re.fullmatch(r'[0-9]{6}\.json\.tmp',path.name) and path.is_file() and not path.is_symlink():
                        path.unlink()
                current.update(status='paused',exitReason='runner_budget_exhausted' if timed_out else current.get('exitReason','worker_failed'),
                               runnerBudgetExhausted=timed_out,shutdownReady=False)
                private_json(root/'worker-state.json',current)
                publisher.save_checkpoint()
                publisher.publish_status(current)
            elif not (root/'publisher-state.json').exists():
                publisher.save_checkpoint()
            # A no-op worker may not upload a checkpoint. Capture newly restored receipts if needed.
            receipts = strict_json((root/'publisher-state.json').read_bytes()).get('receipts', {}) if (root/'publisher-state.json').exists() else {}
            if ARCHIVE_KEY not in receipts:
                publisher.save_checkpoint()
            save_actions_state(guarded,args.bucket,root)
            phase = current.get('phase', getattr(args, 'phase', None))
            data_complete = current.get('dataComplete')
            price_data_complete = current.get('priceDataComplete')
            opening_complete = current.get('openingComplete')
            target_date = current.get('targetDate', getattr(args, 'target_date', None))
            price_required = bool(target_date and target_date >= PRICE_REQUIRED_FROM)
            completed = (not timed_out and exit_code == 0 and
                         (opening_complete is True if phase == 'opening' else
                          data_complete is True and (not price_required or price_data_complete is True)))
            if timed_out or exit_code != 0:
                outcome = 'incomplete_checkpointed' if expected_pause else 'failed'
            elif current.get('noOp'):
                outcome = 'no_work'
            elif completed:
                outcome = 'completed'
            elif current.get('exitReason') == 'failed' and current.get('error'):
                outcome = 'failed'
            else:
                outcome = 'incomplete_checkpointed'
            return dict(result,status=current.get('status','paused'),outcome=outcome,
                phase=phase,targetDate=target_date,
                dataComplete=data_complete,priceDataComplete=price_data_complete,openingComplete=opening_complete,
                unprocessedCount=current.get('unprocessedCount'),retryableCount=current.get('retryableCount'),
                nextRetryAt=current.get('nextRetryAt'),exitReason=current.get('exitReason'),
                publishedAt=current.get('publishedAt', current.get('fullyPublishedAt')),
                publicationCommitted=current.get('publicationCommitted'),
                workerExitCode=exit_code,
                budgetExhausted=timed_out,expectedPause=expected_pause,checkpointSaved=True,historyTraversalCompleted=bool(current.get('historyTraversalCompleted')),
                completedStocks=current.get('completedStocks',0),totalStocks=current.get('totalStocks',0),
                reviewId=current.get('reviewId'),reviewCompleted=current.get('reviewCompleted'),
                pendingStockDates=current.get('pendingStockDates'))
        except BaseException:
            primary_failure = True
            raise
        finally:
            if lease is not None:
                # Keep the primary failure and its private cause chain. A cleanup
                # failure must still fail a run that otherwise succeeded.
                try:
                    lease.release()
                except Exception:
                    if not primary_failure:
                        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode',required=True,choices=('probe','daily','history','auto','review','price_backfill'))
    parser.add_argument('--bucket',required=True);parser.add_argument('--root',required=True)
    parser.add_argument('--region',default='us-east-1');parser.add_argument('--max-minutes',type=float,default=250)
    parser.add_argument('--max-hours',type=float,help='Alternative total budget in hours; includes restore and finalization')
    parser.add_argument('--expected-checkpoint-sha256')
    parser.add_argument('--phase', choices=('opening','close','catchup'))
    parser.add_argument('--target-date')
    parser.add_argument('--review-id')
    parser.add_argument('--review-as-of')
    parser.add_argument('--review-dates')
    parser.add_argument('--backfill-id')
    parser.add_argument('--backfill-from')
    parser.add_argument('--backfill-to')
    parser.add_argument('--backfill-batch-size',type=int,default=20)
    parser.add_argument('--internal-worker',action='store_true',help=argparse.SUPPRESS)
    parser.add_argument('--lease-owner',help=argparse.SUPPRESS)
    args=parser.parse_args()
    if args.target_date:
        valid_date(args.target_date)
        if not args.phase: parser.error('Target date requires a refresh phase')
    if args.phase and args.mode not in ('auto','probe'):
        parser.error('Refresh phases require auto or probe mode')
    if args.mode == 'review':
        if not args.review_id or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',args.review_id):
            parser.error('A bounded review ID is required')
        valid_date(args.review_as_of)
        args.review_dates=validate_dates((args.review_dates or '').split(','),allow_empty=False)
        if args.review_as_of > worker.now()[:10] or any(day >= args.review_as_of for day in args.review_dates):
            parser.error('Review only accepts saved dates before its as-of date')
    elif any((args.review_id,args.review_as_of,args.review_dates)):
        parser.error('Review arguments require review mode')
    if args.mode == 'price_backfill':
        if not args.backfill_id or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',args.backfill_id):
            parser.error('Price backfill requires a stable ID')
        valid_date(args.backfill_from);valid_date(args.backfill_to)
        if args.backfill_from > args.backfill_to or not 1 <= args.backfill_batch_size <= 20:
            parser.error('Invalid price backfill range or batch size')
    elif any((args.backfill_id,args.backfill_from,args.backfill_to)):
        parser.error('Price backfill arguments require price_backfill mode')
    if args.max_hours is not None:
        if not math.isfinite(args.max_hours):parser.error('Invalid max-hours')
        args.max_minutes=args.max_hours*60
    minimum = 10.1 if args.internal_worker else 12
    if not math.isfinite(args.max_minutes) or not minimum <= args.max_minutes <= 300:
        parser.error('max-minutes must be 12..300, including ten minutes reserved for finalization')
    os.umask(0o077)
    if args.internal_worker:
        if args.mode == 'probe' or not args.lease_owner:
            parser.error('Internal worker requires a collection mode and lease owner')
        return execute_worker(args,create_client(args.region))
    started=time.monotonic()
    def interrupted(signum, frame):
        raise KeyboardInterrupt()
    signal.signal(signal.SIGTERM,interrupted)
    try:
        result=run(args,create_client(args.region))
        print(json.dumps(dict(result,elapsedSeconds=round(time.monotonic()-started,2)),separators=(',',':')))
        return 0 if successful_exit(result) else 1
    except Exception as exc:
        root=Path(args.root)
        if root.is_dir() and not root.is_symlink() and not root.resolve().is_relative_to(HERE.parents[1]):
            with (root/'runner-private-error.log').open('a') as log:
                os.chmod(log.name,0o600);traceback.print_exc(file=log)
        error_type = getattr(exc, 'public_type', type(exc).__name__)
        error_stage = getattr(exc, 'public_stage', None)
        public = dict(status='failed', outcome='failed', errorType=error_type)
        if error_stage:
            public['errorStage'] = error_stage
        if isinstance(getattr(exc, 'exit_code', None), int):
            public['workerExitCode'] = exc.exit_code
        print(json.dumps(public,separators=(',',':')))
        return 1


def successful_exit(result):
    if result.get('workerExitCode') not in (None, 0) or result.get('budgetExhausted'):
        return False
    outcome = result.get('outcome')
    target_date = result.get('targetDate')
    if (target_date and target_date >= PRICE_REQUIRED_FROM and
            result.get('dataComplete') is True and result.get('priceDataComplete') is not True):
        return False
    if outcome is not None:
        # A genuine no-op has no incomplete target attached. Never let a
        # stale marker hide an explicitly incomplete opening or close result.
        if outcome == 'no_work' and (result.get('dataComplete') is False or
                                     result.get('openingComplete') is False):
            return False
        return outcome in ('validated', 'completed', 'no_work')
    return result.get('status') in ('validated', 'completed', 'no_work')


if __name__=='__main__':
    raise SystemExit(main())
