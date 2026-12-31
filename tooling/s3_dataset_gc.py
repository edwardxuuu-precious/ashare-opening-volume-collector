"""Standalone, current-object inventory and conservative GC for stock-private-access.

Run manually outside publishing windows. JSON on stdout, progress on stderr.
No saved plan is accepted. Even --apply starts from a fresh read-only inventory.
See docs/deployment/s3-dataset-gc.md for the consumer graph and concurrency boundary.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
import math
from pathlib import Path
import re
import sys
import threading
import time
from typing import NamedTuple

from botocore.exceptions import ClientError, IncompleteReadError, ReadTimeoutError, ResponseStreamingError

if __package__ in (None, ''):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend.chips.history import archive_keys

BUCKET = 'stock-private-access-databucket-bmzud610gtex'
CHIPS = 'data/chips/daily/'
SAMPLE = 'data/chips/'
PROJECTION = 'data/golden-projection/daily/'
TREND = 'data/trend-volume/daily/'
TRIANGLES = 'data/triangles/daily/'
WORKBENCH = 'data/golden-workbench/'
CYCLE = 'data/cycle-bottom/'
PRIVATE = 'collector/chips/'
RAW = PRIVATE + 'raw/'
MODEL = PRIVATE + 'model/'
MODEL_SHARDS = PRIVATE + 'model-shards/'
RECOVERY = PRIVATE + 'recovery/'
STATE = PRIVATE + 'state.json'
ANNOTATIONS = WORKBENCH + 'annotations/'
MANUAL_BOARD = 'data/manual-board/'
CONTROL_PREFIXES = (ANNOTATIONS, MANUAL_BOARD, MODEL, MODEL_SHARDS, RECOVERY)
PUBLICATION = CHIPS + 'concentration-publication.json'
SPACE_SCAN_PUBLICATION = CHIPS + 'space-scan-publication.json'
# src/lib/video-space.ts (f251f47) stores fixed chip/ETF examples here.
# They have no per-generation projection manifest or batch document.
VIDEO_SEEDS = ('d570337576bcd4a5', 'e7f5881700000001')
ACTIONS = 'collector/actions-lease.json'
LEASES = (ACTIONS, PRIVATE + 'lease.json', PROJECTION + 'lease.json',
          TREND + 'lease.json', TRIANGLES + 'lease.json', WORKBENCH + 'update-lease.json')
FAMILIES = (CHIPS, PROJECTION, TREND, TRIANGLES, WORKBENCH, CYCLE, SAMPLE)
SELECTABLE = {'trend_volume': TREND, 'triangles': TRIANGLES, 'golden_projection': PROJECTION,
              'chips_daily': CHIPS, 'chips_raw': RAW}
ROOTS = {prefix + name + '.json': prefix for prefix in FAMILIES
         for name in (('manifest',) if prefix == SAMPLE else ('manifest', 'status'))}
ROOTS.update({STATE: CHIPS, PUBLICATION: CHIPS})
OPTIONAL_ROOTS = {SPACE_SCAN_PUBLICATION: CHIPS}
ID = re.compile('[a-f0-9]{16}')
STOCK = re.compile(r'[0-9]{6}\.json')
DETAIL_BUNDLE = r'bundle-(?:[0-2][0-9]|3[01])'
# Only known direct children are eligible. Unknown layouts retain the whole generation.
LAYOUT = {
    CHIPS: re.compile(r'(?:[0-9]{6}|screening|golden|raw-lineage|concentration(?:-v2|-two-v1)?|space-scan-v1)\.json'),
    PROJECTION: re.compile(r'(?:[0-9]{6}|sh000001|sz399006|screening|batch|manifest|' + DETAIL_BUNDLE + r')\.json'),
    TREND: re.compile(r'(?:[0-9]{6}|screening|' + DETAIL_BUNDLE + r')\.json'),
    TRIANGLES: re.compile(r'(?:bundle-[0-9]{3}|screening|manifest)\.json'),
    RAW: re.compile(r'[0-9]{6}(?:-current-quote|-trade-status|-[a-f0-9]{16})?\.json'),
}
# Descend with delimiters only as far as the large independent subtrees.
SPLIT = {'', 'collector/', PRIVATE, 'data/', SAMPLE, 'data/trend-volume/',
         'data/triangles/', 'data/golden-projection/', RAW, CHIPS, PROJECTION, TREND}
GIB = 1024 ** 3


class Unsafe(RuntimeError):
    """No further mutations allowed."""


class Item(NamedTuple):
    etag: str
    size: int
    modified: float


def check(ok, message):
    if not ok:
        raise Unsafe(message)


def unique_object(pairs):
    obj = dict(pairs)
    check(len(obj) == len(pairs), 'duplicate JSON key')
    return obj


def invalid_number(_):
    raise Unsafe('non-finite JSON value')


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


class Store:
    def __init__(self, client, bucket, workers):
        self.client = client
        self.bucket = bucket
        self.workers = workers
        self.calls = Counter()
        self.lock = threading.Lock()
        # In-process only. A dry-run interrupted by a publisher can repeat
        # discovery without downloading unchanged immutable frames again.
        self.frame_pins = {}

    def count(self, op, amount=1):
        with self.lock:
            self.calls[op] += amount

    def pages(self, prefix, split=False):
        args = dict(Bucket=self.bucket, Prefix=prefix, MaxKeys=1000)
        if split:
            args['Delimiter'] = '/'
        while True:
            self.count('LIST')
            page = self.client.list_objects_v2(**args)
            check(page.get('IsTruncated') in (True, False), 'incomplete LIST response')
            check(len(page.get('Contents', [])) + len(page.get('CommonPrefixes', []))
                  == page['KeyCount'], 'LIST count mismatch')
            yield page
            if not page['IsTruncated']:
                break
            token = page.get('NextContinuationToken')
            check(token and token != args.get('ContinuationToken'), 'broken LIST pagination')
            args['ContinuationToken'] = token

    def read(self, key, etag=None, *, optional=False, expected_sha=None, expected_size=None):
        limit = 128 * 1024 * 1024 if key == STATE or key.startswith(RECOVERY) else 24 * 1024 * 1024
        if key.startswith(MODEL_SHARDS):
            limit = 256 * 1024 * 1024
        # StreamingBody failures after the headers aren't retried by the SDK.
        # Only a truncated transport may retry once against the exact same ETag.
        for attempt in range(2):
            self.count('GET')
            try:
                obj = self.client.get_object(Bucket=self.bucket, Key=key,
                                             **({'IfMatch': etag} if etag else {}))
            except ClientError as exc:
                if optional and exc.response['Error']['Code'] in ('NoSuchKey', '404'):
                    return None
                raise
            stream = obj['Body']
            try:
                check(not etag or obj['ETag'] == etag, f'changed during read: {key}')
                check(0 < obj['ContentLength'] <= limit, f'bad size: {key}')
                data = stream.read(limit + 1)
                self.count('GET_bytes', len(data))
                if len(data) == obj['ContentLength']:
                    break
                check(etag and not attempt and len(data) < obj['ContentLength'], f'incomplete read: {key}')
            except (IncompleteReadError, ReadTimeoutError, ResponseStreamingError):
                if not etag or attempt:
                    raise
            finally:
                stream.close()
        if data.startswith(b'\x1f\x8b'):
            with gzip.GzipFile(fileobj=io.BytesIO(data)) as compressed:
                data = compressed.read(limit + 1)
            check(len(data) <= limit, f'decoded limit: {key}')
        if expected_sha is not None:
            check(hashlib.sha256(data).hexdigest() == expected_sha, f'digest mismatch: {key}')
        if expected_size is not None:
            check(len(data) == expected_size, f'decoded size mismatch: {key}')
        try:
            value = json.loads(data, object_pairs_hook=unique_object, parse_constant=invalid_number)
        except (ValueError, Unsafe) as exc:
            raise Unsafe(f'invalid JSON: {key}') from exc
        check(isinstance(value, dict) and value, f'invalid document: {key}')
        return value

    def active_leases(self):
        def active(key):
            value = self.read(key, optional=True)
            if value is None:
                return False
            expiry = value.get('expiresAt' if key == ACTIONS else 'expires')
            check(type(expiry) in (int, float) and math.isfinite(expiry) and expiry >= 0
                  and isinstance(value.get('owner'), str) and value['owner'], f'invalid lease: {key}')
            return expiry > time.time()

        with ThreadPoolExecutor(min(len(LEASES), self.workers)) as pool:
            return [key for key, held in zip(LEASES, pool.map(active, LEASES)) if held]

    def listing(self, prefix, *, branches=None):
        for page in self.pages(prefix, branches is not None):
            if branches is not None:
                branches.extend(p['Prefix'] for p in page.get('CommonPrefixes', []))
            for entry in page.get('Contents', []):
                key = entry['Key']
                check(key.startswith(prefix) and entry['ETag'] and entry['Size'] >= 0, 'bad LIST item')
                yield key, Item(entry['ETag'], entry['Size'], entry['LastModified'].timestamp())


def family(key):
    """Disjoint reporting buckets, including everything outside the GC allowlist."""
    for prefix in (*FAMILIES, RAW):
        if key.startswith(prefix):
            folder, sep, name = key[len(prefix):].partition('/')
            if sep and not ID.fullmatch(folder):
                if prefix == RAW:
                    return RAW + 'other/', '', name
                return prefix + folder + '/', '', name
            return prefix, folder if sep else '', name
    parts = key.split('/')
    depth = 3 if key.startswith(PRIVATE) else 2 if parts[0] in ('data', 'collector') else 1
    return '/'.join(parts[:min(depth, len(parts) - 1)]) + '/', '', ''


class Inventory:
    def __init__(self, families=tuple(SELECTABLE)):
        check(families and set(families) <= SELECTABLE.keys(), 'invalid GC families')
        self.selected = frozenset(SELECTABLE[name] for name in families)
        # Neither leaf has incoming references from the chip graph. All other
        # combinations use full discovery, including unselected consumers.
        self.leaves_only = self.selected <= {TREND, TRIANGLES}
        self.roots = {k for k, prefix in ROOTS.items() if not self.leaves_only or prefix in self.selected}
        self.groups = defaultdict(dict)
        self.controls = {}
        self.started = time.time()

    def add(self, key, item):
        prefix, gen, _ = family(key)
        group = self.groups[prefix, gen]
        check(key not in group, f'duplicate inventory item: {key}')
        group[key] = item
        if key in ROOTS or key in OPTIONAL_ROOTS or key in LEASES or key.startswith(CONTROL_PREFIXES):
            self.controls[key] = item

    def scan(self, store):
        def subtree(prefix):
            branches = []
            return branches, list(store.listing(prefix, branches=branches if prefix in SPLIT else None))

        pending = sorted(self.selected) if self.leaves_only else ['']
        if self.leaves_only:
            # Record absent as well as released leases for drift detection.
            for key in LEASES:
                if not key.startswith(tuple(self.selected)):
                    for name, item in store.listing(key):
                        if name == key:
                            self.add(name, item)
        with ThreadPoolExecutor(store.workers) as pool:
            while pending:
                children = []
                for branches, items in pool.map(subtree, pending):
                    children.extend(branches)
                    for key, item in items:
                        self.add(key, item)
                pending = children
        check(self.roots <= self.controls.keys(), f'missing controls: {sorted(self.roots - self.controls.keys())}')
        return self


def fields(value):
    """Walk nested publications, state rows and the entire annotation history."""
    if isinstance(value, dict):
        for name, child in value.items():
            yield name, child
            if isinstance(child, (dict, list)):
                yield from fields(child)
    elif isinstance(value, list):
        for child in value:
            if isinstance(child, (dict, list)):
                yield from fields(child)
            else:
                yield '', child


SCHEMAS = {
    SAMPLE: 'stock.chips', CHIPS: 'stock.chips.market', PROJECTION: 'stock.golden-projection.daily',
    TREND: 'stock.trend-volume.daily', TRIANGLES: 'stock.triangles.daily',
    WORKBENCH: 'stock.golden', CYCLE: 'stock.cycle-bottom',
}


def recovery_generation(key):
    match = re.fullmatch(r'collector/chips/recovery/([0-9a-f]{16})-[0-9a-f]{12}\.json', key)
    check(match is not None, key)
    return match[1]


def validate_recovery(key, doc):
    expected = recovery_generation(key)
    validate_control(STATE, doc)
    check(doc.get('dataset_id') == expected, f'recovery identity mismatch: {key}')


def validate_control(key, doc):
    if key.startswith(MANUAL_BOARD):
        check(key == MANUAL_BOARD + 'board.json' and doc.get('schema') == 'stock.manual-board.v1'
              and isinstance(doc.get('items'), list), key)
        return
    if key.startswith(ANNOTATIONS):
        check(doc.get('schema') == 'stock.golden.annotations.v1'
              and key == ANNOTATIONS + str(doc.get('symbol')) + '.json'
              and all(isinstance(doc.get(k), list) for k in ('drawings', 'reviews')), key)
        return
    prefix = ROOTS.get(key) or OPTIONAL_ROOTS[key]
    if key == STATE:
        check(doc.get('active_slot') == doc.get('dataset_id') and isinstance(doc.get('rows'), dict), key)
    elif key == PUBLICATION:
        source = doc.get('source')
        check(doc.get('schema') == 'stock.chips.concentration.publication.v1'
              and isinstance(source, dict) and source.get('dataset_id') == doc.get('dataset_id')
              and source.get('active_slot') == doc.get('dataset_id')
              and doc.get('payload_key') == f"{CHIPS}{doc.get('dataset_id')}/concentration-two-v1.json", key)
    elif key == SPACE_SCAN_PUBLICATION:
        check(doc.get('schema') == 'stock.video-space.scan.publication.v1'
              and ID.fullmatch(str(doc.get('dataset_id')))
              and doc.get('payload_key') == f"{CHIPS}{doc.get('dataset_id')}/space-scan-v1.json", key)
    elif key.endswith('status.json'):
        allowed = {CHIPS: ('RUNNING', 'PAUSED_BUDGET', 'PAUSED_WORKER_TIMEOUT', 'SOURCE_UNAVAILABLE', 'COMMITTED'),
                   CYCLE: ('partial', 'ready', 'failed'),
                   WORKBENCH: ('RUNNING', 'COMPLETE', 'PARTIAL', 'FAILED')}
        check(doc.get('state') in allowed.get(prefix, ('RUNNING', 'SOURCE_PENDING', 'COMMITTED', 'FAILED')), key)
        if prefix != CYCLE:
            expected = 'stock.golden.update.v1' if prefix == WORKBENCH else SCHEMAS[prefix] + '.status.v1'
            check(doc.get('schema') == expected and 'dataset_id' in doc, key)
        if doc['state'] not in ('COMMITTED', 'COMPLETE'):
            return  # A pending status can have a null ID. Other pointers still count.
    else:
        expected = 'stock.golden.watchlist.v1' if prefix == WORKBENCH else SCHEMAS[prefix] + '.manifest.v1'
        check(doc.get('schema') == expected, key)
        if prefix == CHIPS:
            check(doc.get('active_slot') == doc.get('dataset_id'), key)
        if prefix in (PROJECTION, TREND):
            check(ID.fullmatch(str(doc.get('source_dataset_id'))), key)
        if prefix in (PROJECTION, WORKBENCH):
            check(isinstance(doc.get('archives'), list), key)
        if prefix == PROJECTION:
            check('previous_dataset_id' in doc, key)
    check(ID.fullmatch(str(doc.get('version' if prefix == CYCLE else 'dataset_id'))), key)


class Plan:
    def __init__(self, store, inventory, min_age_hours):
        self.store = store
        self.inv = inventory
        self.reasons = defaultdict(set)
        self.cutoff = inventory.started - min_age_hours * 3600
        self.stats = Counter()
        self.inspected = set()
        self.lineage_digests = {}
        self.complete = False

    def pin(self, prefix, gen, reason):
        check(isinstance(gen, str) and ID.fullmatch(gen), f'invalid generation in {reason}')
        self.reasons[prefix, gen].add(reason)
        if prefix == CHIPS:
            self.reasons[RAW, gen].add('chip generation')

    def links(self, prefix, doc, key):
        if prefix == CYCLE and 'version' in doc:
            self.pin(CYCLE, doc['version'], key)
        archives = doc.get('archives', [])
        check(isinstance(archives, list), key)
        for entry in archives:
            check(isinstance(entry, dict) and 'dataset_id' in entry and entry['dataset_id'], key)
        if prefix in (PROJECTION, WORKBENCH) and key.endswith('/manifest.json'):
            published = [doc['dataset_id'], *(entry['dataset_id'] for entry in archives)]
            if doc.get('previous_dataset_id') is not None:
                published.append(doc['previous_dataset_id'])
            for gen in published:
                manifest = f'{prefix}{gen}/manifest.json'
                check(manifest in self.inv.groups.get((prefix, gen), {}), f'missing published manifest: {manifest}')
        for field, value in fields(doc):
            if value is None:
                continue
            if field in ('dataset_id', 'previous_dataset_id', 'active_slot', 'previous_slot'):
                self.pin(prefix, value, key)
            elif field == 'source_dataset_id' and prefix in (TREND, PROJECTION, WORKBENCH, CHIPS):
                # Independent watchlist receipt IDs cannot endanger a colliding legacy chip ID.
                self.pin(CHIPS, value, key)
            elif field == 'reused_from_generation':
                self.pin(RAW, value, key)
            elif field == 'quote_refresh_parent_checkpoint':
                check(isinstance(value, str), key)
                recovery_generation(value)
                if value not in self.inspected:
                    self.inspected.add(value)
                    item = self.inv.controls.get(value)
                    parent = self.store.read(value, item.etag if item else None)
                    validate_recovery(value, parent)
                    self.links(CHIPS, parent, value)
            elif isinstance(value, str) and value.startswith(('data/', RAW)):
                target, gen, _ = family(value)
                if gen:
                    self.pin(target, gen, key)

    def metadata(self, pair):
        prefix, gen = pair
        group = self.inv.groups[pair]
        base = prefix + gen + '/'
        if prefix == PROJECTION and gen in VIDEO_SEEDS:
            return []
        names = ('screening.json',) if prefix == TREND else ('manifest.json', 'batch.json')
        keys = [base + name for name in names if base + name in group]
        check(keys, f'no protected dataset metadata: {base}')
        result = []
        for key in keys:
            doc = self.store.read(key, group[key].etag)
            check(doc.get('dataset_id') == gen and isinstance(doc.get('source_dataset_id'), str), key)
            result.append((key, doc))
        return result

    def published_screen(self, prefix, doc):
        gen = doc['dataset_id']
        group = self.inv.groups.get((prefix, gen), {})
        base = prefix + gen + '/'
        key = base + 'screening.json'
        check(key in group, f'missing published screening: {key}')
        size = None
        if prefix == TRIANGLES:
            immutable = base + 'manifest.json'
            check(immutable in group and self.store.read(immutable, group[immutable].etag) == doc,
                  f'invalid published manifest: {immutable}')
            screen, bundles = doc.get('screening'), doc.get('bundles')
            check(isinstance(screen, dict) and screen.get('file') == 'screening.json'
                  and isinstance(bundles, list) and bundles, f'invalid output list: {immutable}')
            sha, size = screen.get('sha256'), screen.get('bytes')
            check(type(size) is int and size > 0, f'invalid screening size: {immutable}')
            seen = set()
            for bundle in bundles:
                name = bundle.get('file') if isinstance(bundle, dict) else None
                check(isinstance(name, str) and re.fullmatch(r'bundle-[0-9]{3}\.json', name)
                      and name not in seen and base+name in group, f'invalid published bundle: {immutable}')
                seen.add(name)
        else:
            sha = doc.get('screening_sha256')
        check(isinstance(sha, str) and re.fullmatch('[0-9a-f]{64}', sha), f'invalid screening digest: {key}')
        value = self.store.read(key, group[key].etag, expected_sha=sha, expected_size=size)
        check(value.get('schema') == SCHEMAS[prefix] + '.screen.v1' and value.get('dataset_id') == gen
              and value.get('as_of') == doc.get('as_of') and isinstance(value.get('rows'), list), key)
        if prefix == TREND:
            check(value.get('source_dataset_id') == doc['source_dataset_id'], key)
            self.links(prefix, value, key)

    def discover(self):
        self.complete = False
        self.discover_roots()
        if RAW in self.inv.selected:
            self.replay()
        self.complete = True

    def discover_roots(self):
        check(self.inv.roots <= self.inv.controls.keys(), 'incomplete inventory')
        # Fixed consumers in src/lib/video-space.ts and tooling/verify_chip_performance.py.
        for gen in ('31c3b953170dd239', *VIDEO_SEEDS):
            self.pin(PROJECTION, gen, 'video-space')
        for gen in ('105823211e44568a', 'b6b7196f317c4f9f', 'c9b4155a3e9c87e4'):
            self.pin(CHIPS, gen, 'fixed reader')
        for pair, group in self.inv.groups.items():
            prefix, gen = pair
            if not gen:
                continue
            if prefix not in self.inv.selected:
                self.pin(*pair, 'inventory only')
            elif max(item.modified for item in group.values()) >= self.cutoff:
                self.pin(*pair, 'age')
            elif any(not LAYOUT[prefix].fullmatch(k[len(prefix) + 17:]) for k in group):
                self.pin(*pair, 'unknown layout')
        visited = set()
        for key, item in self.inv.controls.items():
            if key in LEASES or key.startswith((MODEL, MODEL_SHARDS)):
                continue
            if key.startswith(RECOVERY):
                recovery_generation(key)
                if key not in self.inspected:
                    self.inspected.add(key)
                    doc = self.store.read(key, item.etag)
                    validate_recovery(key, doc)
                    self.links(CHIPS, doc, key)
                continue
            doc = self.store.read(key, item.etag)
            validate_control(key, doc)
            self.links(ROOTS.get(key) or OPTIONAL_ROOTS.get(key, WORKBENCH), doc, key)
            if key in (TREND + 'manifest.json', TRIANGLES + 'manifest.json'):
                self.published_screen(ROOTS[key], doc)
                visited.add((ROOTS[key], doc['dataset_id']))
            if key == CHIPS + 'manifest.json' and 'raw_lineage_sha256' in doc:
                gen = doc['dataset_id']
                index = f'{CHIPS}{gen}/raw-lineage.json'
                check(index in self.inv.groups.get((CHIPS, gen), {}), f'missing published index: {index}')
                self.lineage_digests[gen] = doc['raw_lineage_sha256']
            if key == STATE:
                self.stats['state_rows'] = len(doc['rows'])
                self.stats['state_raw_paths'] = sum(isinstance(v, str) and v.startswith(RAW)
                                                    for _, v in fields(doc))
            if key.startswith(ANNOTATIONS):
                self.stats['annotations'] += 1
        # Old trend screens can pin chip generations. Only daily chip GC
        # needs these edges; incomplete drafts have no outgoing trend links.
        consumers = {PROJECTION, WORKBENCH}
        if CHIPS in self.inv.selected:
            consumers.add(TREND)
        with ThreadPoolExecutor(self.store.workers) as pool:
            while True:
                pending = {pair for pair in self.reasons if pair[0] in consumers
                           and pair in self.inv.groups} - visited
                if not pending:
                    break
                for pair, docs in zip(sorted(pending), pool.map(self.metadata, sorted(pending))):
                    for key, doc in docs:
                        self.links(pair[0], doc, key)
                visited.update(pending)
        if RAW not in self.inv.selected:
            return
        for gen in VIDEO_SEEDS:
            for key in self.inv.groups.get((PROJECTION, gen), {}):
                check(STOCK.fullmatch(key.rsplit('/', 1)[-1]), f'unknown video seed: {key}')
                for raw in self.raw_links(key):
                    self.pin(RAW, raw, 'video-space')
                self.stats['video_seed_GET'] += 1

    def raw_links(self, key):
        prefix, gen, _ = family(key)
        code = key.rsplit('/', 1)[-1][:6]
        if prefix == MODEL:
            doc = self.store.read(key, self.inv.groups[MODEL, ''][key].etag)
            check(doc.get('security_id') == code, key)
            candidates = [doc[k] for k in ('_source_raw_key', '_archive_base_key') if doc.get(k)]
        else:
            doc = self.store.read(key, self.inv.groups[prefix, gen][key].etag)
            check(doc.get('dataset_id') == gen and doc.get('security_id') == code
                  and doc.get('schema') == 'stock.chips.market.stock.v1', key)
            candidates = archive_keys(doc)
            for field in ('prior_source_raw_key', 'original_history_raw_key', 'same_session_cached_raw_key',
                          'archive_base_raw_key'):
                pointer = doc.get('source', {}).get(field)
                if pointer:
                    candidates.append(pointer)
        return self.raw_ids(candidates, code, key)

    @staticmethod
    def raw_ids(candidates, code, key):
        ids = set()
        for path in candidates:
            check(isinstance(path, str) and path.startswith(RAW), key)
            directory, sep, leaf = path[len(RAW):].partition('/')
            check(sep and leaf.startswith(code), f'unexpected raw pointer: {key}')
            if ID.fullmatch(directory):
                ids.add(directory)
        return ids

    def pin_lineage(self, gen, group):
        key = f'{CHIPS}{gen}/raw-lineage.json'
        if key not in group:
            return False
        # The same immutable index must describe exactly the frames in this
        # LIST, including their ETags. Never trust a stale or partial index.
        doc = self.store.read(key, group[key].etag)
        self.stats['lineage_GET'] += 1
        checksum = doc.pop('sha256', None)
        check(checksum == digest(doc) and self.lineage_digests.get(gen, checksum) == checksum,
              f'lineage digest mismatch: {key}')
        frames = sorted([name[:6], item.etag] for path, item in group.items()
                        if STOCK.fullmatch(name := path.rsplit('/', 1)[-1]))
        check(doc.get('schema') == 'stock.chips.raw-lineage.v1' and doc.get('dataset_id') == gen
              and frames and doc.get('frames_sha256') == digest(frames), f'lineage frame mismatch: {key}')
        ids, paths = doc.get('raw_generations'), doc.get('raw_keys')
        check(isinstance(ids, list) and gen in ids and all(isinstance(v, str) and ID.fullmatch(v) for v in ids)
              and ids == sorted(set(ids)), f'bad lineage generations: {key}')
        # Repair paths are outside the generational delete allowlist. Require
        # an explicit known layout so a generation cannot be hidden here.
        codes = {code for code, _ in frames}
        check(isinstance(paths, list) and all(
            isinstance(path, str) and re.fullmatch(RAW + r'repair-[0-9]{4}-[0-9]{2}-[0-9]{2}/[^/]+', path)
            and LAYOUT[RAW].fullmatch(path.rsplit('/', 1)[1]) and path.rsplit('/', 1)[1][:6] in codes
            for path in paths) and paths == sorted(set(paths)), f'bad lineage raw keys: {key}')
        for raw in ids:
            self.pin(RAW, raw, key)
        self.stats['indexed_frames'] += len(frames)
        self.stats['non_generation_raw_keys'] += len(paths)
        return True

    def pin_model_shard(self, key, item):
        doc = self.store.read(key, item.etag)
        self.stats['model_shard_GET'] += 1
        shard = doc.get('shard')
        check(doc.get('schema') == 'stock.chips.model-shard.v1' and type(shard) is int and 0 <= shard < 64
              and key == f'{MODEL_SHARDS}shard-{shard:02d}.json' and isinstance(doc.get('models'), dict), key)
        for code, model in doc['models'].items():
            check(re.fullmatch('[0-9]{6}', code) and isinstance(model, dict) and model.get('security_id') == code
                  and int(hashlib.sha256(code.encode()).hexdigest(), 16) % 64 == shard, key)
            candidates = [model[k] for k in ('_source_raw_key', '_archive_base_key') if model.get(k)]
            for raw in self.raw_ids(candidates, code, key):
                self.pin(RAW, raw, key)

    def replay(self):
        indexed = set()
        for (prefix, gen), group in self.inv.groups.items():
            if prefix == CHIPS and gen and (prefix, gen) in self.reasons and self.pin_lineage(gen, group):
                indexed.add(gen)
        # Model pointers are independent of the last committed generation.
        # Read large shards serially to bound memory even with many workers.
        if self.raw_count():
            for key, item in self.inv.groups.get((MODEL_SHARDS, ''), {}).items():
                self.pin_model_shard(key, item)
        # archive_keys can only select this stock's raw files. Protect entire
        # generations; once all candidates for a code are pinned, further GETs
        # for that code cannot affect the decision.
        by_code = defaultdict(set)
        for (prefix, gen), group in self.inv.groups.items():
            if prefix == RAW and gen and (RAW, gen) not in self.reasons:
                for key in group:
                    by_code[key.rsplit('/', 1)[-1][:6]].add(gen)
        sources = defaultdict(list)
        for (prefix, gen), group in self.inv.groups.items():
            if prefix == MODEL or (prefix == CHIPS and gen and gen not in indexed and (CHIPS, gen) in self.reasons):
                for key in group:
                    name = key.rsplit('/', 1)[-1]
                    if STOCK.fullmatch(name):
                        sources[name[:6]].append(key)
        self.stats['frame_and_model_objects'] = sum(map(len, sources.values()))
        # Check the codes with the most possible dependencies first.
        codes = sorted(by_code, key=lambda code: (-len(by_code[code]), code))
        queue = ((code, key) for code in codes for key in sources[code])
        pending = {}
        with ThreadPoolExecutor(self.store.workers) as pool:
            while True:
                while len(pending) < self.store.workers:
                    source = next(queue, None)
                    if source is None:
                        break
                    code, key = source
                    if all((RAW, gen) in self.reasons for gen in by_code[code]):
                        continue
                    identity = None
                    if key.startswith(CHIPS):
                        _, generation, _ = family(key)
                        identity = (key, self.inv.groups[CHIPS, generation][key])
                        if identity in self.store.frame_pins:
                            for gen in self.store.frame_pins[identity]:
                                self.pin(RAW, gen, 'archive_keys')
                            self.stats['unchanged_frames'] += 1
                            continue
                    pending[pool.submit(self.raw_links, key)] = key, identity
                if not pending:
                    break
                for job in wait(pending, return_when=FIRST_COMPLETED).done:
                    key, identity = pending.pop(job)
                    pins = job.result()
                    if identity:
                        self.store.frame_pins[identity] = tuple(map(sys.intern, pins))
                    for gen in pins:
                        self.pin(RAW, gen, 'model' if key.startswith(MODEL) else 'archive_keys')
                    self.stats['model_GET' if key.startswith(MODEL) else 'frame_GET'] += 1
                    n = self.stats['frame_GET'] + self.stats['model_GET']
                    if n % 2000 == 0:
                        print(f'Replay reads {n}, raw generations still under review {self.raw_count()}', file=sys.stderr)

    def raw_count(self):
        return sum(prefix == RAW and bool(gen) and (prefix, gen) not in self.reasons
                   for prefix, gen in self.inv.groups)

    def eligible(self, pair):
        check(self.complete, 'incomplete reference scan')
        return pair[0] in self.inv.selected and bool(pair[1]) and pair not in self.reasons

    def summary(self):
        result = {}
        for (prefix, gen), group in sorted(self.inv.groups.items()):
            kind = 'reclaimable' if self.eligible((prefix, gen)) else 'protected'
            row = result.setdefault(prefix, {k: {'ids': [], 'objects': 0, 'bytes': 0}
                                             for k in ('protected', 'reclaimable')})[kind]
            if gen:
                row['ids'].append(gen)
            row['objects'] += len(group)
            row['bytes'] += sum(item.size for item in group.values())
        total = defaultdict(Counter)
        for rows in result.values():
            for kind, row in rows.items():
                row['datasets'] = len(row['ids'])
                for field in ('datasets', 'objects', 'bytes'):
                    total[kind][field] += row[field]
                row['GiB'] = row['bytes'] / GIB
        for row in total.values():
            row['GiB'] = row['bytes'] / GIB
        return {'families': [name for name, p in SELECTABLE.items() if p in self.inv.selected],
                'inventory_scope': 'selected_and_leases' if self.inv.leaves_only else 'bucket',
                'prefixes': result, 'total': total, 'evidence': self.stats,
                'absent_fixed_chips': sorted(gen for (prefix, gen), reasons in self.reasons.items()
                                             if not self.inv.leaves_only and prefix == CHIPS and 'fixed reader' in reasons
                                             and (prefix, gen) not in self.inv.groups)}

    def changed_controls(self):
        def check_prefix(prefix):
            listing = self.store.listing(prefix, branches=None if prefix in CONTROL_PREFIXES else [])
            return {k: item for k, item in listing if k in self.inv.roots or k in LEASES
                    or (not self.inv.leaves_only and k.startswith(CONTROL_PREFIXES))}

        parents = {key.rpartition('/')[0] + '/' for key in (*self.inv.roots, *LEASES)}
        if not self.inv.leaves_only:
            parents.update(CONTROL_PREFIXES)
        with ThreadPoolExecutor(self.store.workers) as pool:
            latest = {k: v for result in pool.map(check_prefix, parents) for k, v in result.items()}
        return sorted(k for k in latest.keys() | self.inv.controls.keys()
                      if latest.get(k) != self.inv.controls.get(k))

    def delete(self, receipt):
        check(self.complete, 'incomplete reference scan')
        check(self.store.client.get_bucket_versioning(Bucket=self.store.bucket).get('Status') == 'Enabled',
              'requires versioned bucket')
        # Delete only inventoried ETags. Never delete a VersionId, retry a batch
        # or accept an empty/partial 200 response as confirmation.
        for pair, group in sorted(self.inv.groups.items(), key=lambda p: p[0][0] == RAW):
            if not self.eligible(pair):
                continue
            keys = sorted(group)
            remaining = group.copy()
            for start in range(0, len(keys), 1000):
                batch = keys[start:start + 1000]
                check(dict(self.store.listing(pair[0] + pair[1] + '/')) == remaining,
                      'generation membership, timestamp or ETag changed')
                check(not self.changed_controls(), 'control changed before delete')
                check(not self.store.active_leases(), 'writer lease before delete')
                objects = [{'Key': key, 'ETag': group[key].etag.strip('"')} for key in batch]
                self.store.count('DELETE')
                response = self.store.client.delete_objects(Bucket=self.store.bucket,
                                                            Delete={'Objects': objects, 'Quiet': False})
                done = [v['Key'] for v in response.get('Deleted', [])]
                receipt['confirmed_objects'] += len(done)
                receipt['confirmed_bytes'] += sum(group[k].size for k in done)
                check(not response.get('Errors') and sorted(done) == batch, 'partial delete, rescan required')
                for key in done:
                    del remaining[key]
                receipt['batches'] += 1


def report(plan, apply, initial_leases, receipt):
    plan.discover()
    result = plan.summary()
    changed = plan.changed_controls()
    leases = sorted(set(initial_leases) | set(plan.store.active_leases()))
    if apply:
        check(not changed and not leases, 'writer lease or changed control')
        plan.delete(receipt)
    result.update(mode='apply' if apply else 'dry-run', bucket=plan.store.bucket,
                  started_at=datetime.fromtimestamp(plan.inv.started, timezone.utc).isoformat(),
                  min_age_hours=(plan.inv.started - plan.cutoff) / 3600,
                  active_leases=leases, changed_controls=changed,
                  calls=plan.store.calls, receipt=receipt)
    print(json.dumps(result, sort_keys=True))
    print('Current S3 objects | protected datasets/objects/GiB | reclaimable datasets/objects/GiB',
          file=sys.stderr)
    for prefix, values in [*result['prefixes'].items(), ('TOTAL', result['total'])]:
        print(prefix, *(f"{r['datasets']}/{r['objects']}/{r['GiB']:.6f}" for r in values.values()),
              file=sys.stderr)
    print('Requests', dict(plan.store.calls), 'Evidence', dict(plan.stats), file=sys.stderr)
    if changed or leases:
        print('Inventory only. Apply blocked by changed controls or writer leases.', file=sys.stderr)
    return result


def run(args, store, receipt):
    initial = store.active_leases()
    if args.apply:
        check(not initial, f'writer lease: {initial}')
        store.frame_pins.clear()
    inventory = Inventory(getattr(args, 'families', tuple(SELECTABLE))).scan(store)
    print('Listed', sum(map(len, inventory.groups.values())), 'current objects', file=sys.stderr)
    plan = Plan(store, inventory, args.min_age_hours)
    return report(plan, args.apply, initial, receipt)


def options():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--bucket', default=BUCKET)
    parser.add_argument('--profile', default='dev')
    parser.add_argument('--region', default='us-east-1')
    parser.add_argument('--workers', type=int, default=16)
    parser.add_argument('--min-age-hours', type=int, default=48)
    parser.add_argument('--families', nargs='+', action='extend', metavar='NAME',
                        help='all (default) or comma/space-separated: ' + ', '.join(SELECTABLE))
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='read-only (default)')
    mode.add_argument('--apply', action='store_true', help='delete in a quiescent maintenance window')
    args = parser.parse_args()
    names = [name for group in (args.families or ['all']) for name in group.split(',')]
    if names == ['all']:
        names = list(SELECTABLE)
    if not set(names) <= SELECTABLE.keys() or len(set(names)) != len(names):
        parser.error('choose all alone or unique families from ' + ', '.join(SELECTABLE))
    args.families = tuple(names)
    if args.min_age_hours < 48 or not 1 <= args.workers <= 64:
        parser.error('require --min-age-hours >= 48 and 1..64 workers')
    return args


def connect(args):
    import boto3
    from botocore.config import Config
    session = boto3.Session(profile_name=args.profile, region_name=args.region)
    config = Config(connect_timeout=12, read_timeout=60, max_pool_connections=args.workers,
                    retries={'mode': 'standard', 'total_max_attempts': 1 if args.apply else 4})
    return Store(session.client('s3', config=config), args.bucket, args.workers)


if __name__ == '__main__':
    args = options()
    store = connect(args)
    receipt = Counter(confirmed_objects=0, confirmed_bytes=0, batches=0)
    try:
        run(args, store, receipt)
    except Exception as exc:
        print(json.dumps(dict(blocked=str(exc), calls=store.calls, receipt=receipt)), file=sys.stderr)
        sys.exit(1)
