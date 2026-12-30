"""Offline S3 inventory, reachability, and destructive-boundary tests."""
import _bootstrap
import contextlib
from collections import Counter
from datetime import datetime, timezone
import gzip
import hashlib
import io
import json
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace

from botocore.exceptions import ClientError

from tooling import s3_dataset_gc as gc


A, B, C, D, E, F, G, H, I, J = (f'{i:016x}' for i in range(10))
CODE = '000001'
OLD = time.time() - 7 * 86400


def path(prefix, gen, name='000001.json'):
    return f'{prefix}{gen}/{name}'


def frame(gen=A, **values):
    return dict(schema='stock.chips.market.stock.v1', dataset_id=gen,
                security_id=CODE, chip_status='READY', **values)


def sha(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


class MemoryS3:
    """Implements delimiter + paginated LIST, conditional reads and current-key deletes."""
    def __init__(self):
        self.files = {}
        self.reads = []
        self.deletes = []
        self.versioning = 'Enabled'
        self.page_size = 1000
        self.error = None
        self.after_delete = None

    def save(self, key, doc=None, *, modified=OLD, compress=False):
        data = doc if isinstance(doc, bytes) else json.dumps(doc or {'ok': True}).encode()
        if compress:
            data = gzip.compress(data, mtime=0)
        self.files[key] = data, dict(Key=key, Size=len(data), ETag='"' + hashlib.sha256(data).hexdigest() + '"',
                                     LastModified=datetime.fromtimestamp(modified, timezone.utc))

    def list_objects_v2(self, Bucket, Prefix, MaxKeys, Delimiter=None, ContinuationToken='0'):
        entries = {}
        for key, (_, meta) in self.files.items():
            if not key.startswith(Prefix):
                continue
            tail = key[len(Prefix):]
            if Delimiter and Delimiter in tail:
                entries[Prefix + tail.partition(Delimiter)[0] + Delimiter] = None
            else:
                entries[key] = meta
        start = int(ContinuationToken)
        end = start + min(self.page_size, MaxKeys)
        keys = sorted(entries)[start:end]
        return dict(KeyCount=len(keys), IsTruncated=end < len(entries), NextContinuationToken=str(end),
                    Contents=[entries[k] for k in keys if entries[k]],
                    CommonPrefixes=[{'Prefix': k} for k in keys if not entries[k]])

    def get_object(self, Bucket, Key, IfMatch=None):
        self.reads.append(Key)
        if Key not in self.files:
            raise ClientError({'Error': {'Code': 'NoSuchKey'}}, 'GetObject')
        data, meta = self.files[Key]
        if IfMatch and IfMatch != meta['ETag']:
            raise ClientError({'Error': {'Code': 'PreconditionFailed'}}, 'GetObject')
        return dict(Body=io.BytesIO(data), ContentLength=len(data), ETag=meta['ETag'])

    def get_bucket_versioning(self, Bucket):
        return {'Status': self.versioning}

    def delete_objects(self, Bucket, Delete):
        self.deletes.append(Delete['Objects'])
        result = dict(Deleted=[], Errors=[])
        for item in Delete['Objects']:
            key = item['Key']
            if set(item) != {'Key', 'ETag'} or not item['ETag']:
                raise AssertionError(item)
            if self.error == key or self.files[key][1]['ETag'].strip('"') != item['ETag']:
                result['Errors'].append(dict(Key=key, Code='PreconditionFailed'))
            else:
                del self.files[key]
                result['Deleted'].append(dict(Key=key))
        if self.after_delete:
            self.after_delete()
        return result


class DatasetGC(unittest.TestCase):
    def setUp(self):
        self.s3 = MemoryS3()
        self.store = gc.Store(self.s3, 'test', 3)
        save = self.s3.save
        for prefix, schema in gc.SCHEMAS.items():
            root = dict(schema=schema + '.manifest.v1', dataset_id=A)
            if prefix == gc.CYCLE:
                root = dict(schema=schema + '.manifest.v1', version=A)
            if prefix == gc.WORKBENCH:
                root.update(schema='stock.golden.watchlist.v1', archives=[], source_dataset_id=A)
            if prefix == gc.CHIPS:
                root['active_slot'] = A
            if prefix in (gc.PROJECTION, gc.TREND):
                root['source_dataset_id'] = A
            if prefix == gc.PROJECTION:
                root.update(previous_dataset_id=None, archives=[])
            if prefix in (gc.TRIANGLES, gc.TREND):
                screen = dict(schema=schema+'.screen.v1', dataset_id=A, rows=[])
                if prefix == gc.TREND:
                    screen['source_dataset_id'] = A
                raw = json.dumps(screen).encode()
                save(path(prefix, A, 'screening.json'), raw, compress=True)
                checksum = hashlib.sha256(raw).hexdigest()
                if prefix == gc.TRIANGLES:
                    root.update(screening=dict(file='screening.json', bytes=len(raw), sha256=checksum),
                                bundles=[dict(file='bundle-000.json')])
                    save(path(prefix, A, 'bundle-000.json'))
                else:
                    root.update(screening_sha256=checksum)
            save(prefix + 'manifest.json', root)
            if prefix != gc.SAMPLE:
                status = dict(schema=schema + '.status.v1', state='COMMITTED', dataset_id=A)
                if prefix == gc.WORKBENCH:
                    status.update(schema='stock.golden.update.v1', state='COMPLETE')
                if prefix == gc.CYCLE:
                    status = dict(state='partial')
                save(prefix + 'status.json', status)
            if prefix in (gc.PROJECTION, gc.WORKBENCH, gc.TRIANGLES):
                save(path(prefix, A, 'manifest.json'), root)
        save(path(gc.CHIPS, A), frame(), compress=True)
        save(gc.STATE, dict(dataset_id=A, active_slot=A, rows={}), compress=True)
        self.publication(A)
        self.stale = path(gc.TREND, B)
        save(self.stale)

    def publication(self, gen):
        key = path(gc.CHIPS, gen, 'concentration-two-v1.json')
        self.s3.save(key)
        self.s3.save(gc.PUBLICATION, dict(schema='stock.chips.concentration.publication.v1',
                                         dataset_id=gen, source=dict(dataset_id=gen, active_slot=gen),
                                         payload_key=key))

    def plan(self, age=48):
        plan = gc.Plan(self.store, gc.Inventory().scan(self.store), age)
        plan.discover()
        return plan

    def run_gc(self, apply=False):
        with contextlib.redirect_stdout(io.StringIO()) as output, contextlib.redirect_stderr(io.StringIO()):
            inv = gc.Inventory().scan(self.store)
            gc.report(gc.Plan(self.store, inv, 48), apply, self.store.active_leases(), Counter())
        return json.loads(output.getvalue())

    def scoped(self, *names, apply=True):
        with patch('sys.argv', ['gc', '--apply' if apply else '--dry-run', '--families', *names]), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return gc.run(gc.options(), self.store, Counter())

    def test_fast_families_are_scoped_before_list_and_preserve_all_leases(self):
        self.s3.page_size = 1
        triangle = path(gc.TRIANGLES, B, 'bundle-000.json')
        for key in (triangle, path(gc.RAW, C), path(gc.CHIPS, D), gc.MODEL + CODE + '.json'):
            self.s3.save(key)
        for key in gc.LEASES:
            self.s3.save(key, {'owner': 'idle', 'expiresAt' if key == gc.ACTIONS else 'expires': 0})
        before = set(self.s3.files)
        with patch.object(self.s3, 'list_objects_v2', wraps=self.s3.list_objects_v2) as listing:
            dry = self.scoped('trend_volume,triangles', apply=False)
            self.assertFalse(self.s3.deletes)
            result = self.scoped('triangles', 'trend_volume')
        self.assertEqual(dry['prefixes'], result['prefixes'])
        self.assertEqual(result['families'], ['trend_volume', 'triangles'])
        self.assertEqual(result['receipt']['confirmed_objects'], 2)
        self.assertEqual(before - self.s3.files.keys(), {triangle, self.stale})
        self.assertTrue(all(self.s3.reads.count(k) >= 6 for k in gc.LEASES))
        self.assertFalse(any(k.startswith((gc.CHIPS, gc.RAW, gc.MODEL, gc.MODEL_SHARDS)) for k in self.s3.reads))
        self.assertTrue(all(call.kwargs['Prefix'] and not call.kwargs['Prefix'].startswith(
            (gc.CHIPS, gc.RAW, gc.MODEL, gc.MODEL_SHARDS)) for call in listing.call_args_list))

    def test_fast_families_refuse_missing_invalid_and_changed_controls(self):
        for key in (gc.TREND+'manifest.json', gc.TREND+'status.json', path(gc.TREND, A, 'screening.json'),
                    gc.TRIANGLES+'manifest.json', gc.TRIANGLES+'status.json', path(gc.TRIANGLES, A, 'manifest.json')):
            original = self.s3.files.pop(key)
            with self.subTest(key=key), self.assertRaises(gc.Unsafe):
                self.scoped('trend_volume,triangles')
            self.s3.save(key, dict(dataset_id=B))
            with self.subTest(key=key), self.assertRaises(gc.Unsafe):
                self.scoped('trend_volume,triangles')
            self.s3.files[key] = original
        for key in gc.LEASES:
            self.s3.save(key, {'owner': 'writer', 'expiresAt' if key == gc.ACTIONS else 'expires': time.time()+300})
            with self.assertRaisesRegex(gc.Unsafe, 'writer lease'):
                self.scoped('trend_volume')
            del self.s3.files[key]
        inv = gc.Inventory(('trend_volume',)).scan(self.store)
        plan = gc.Plan(self.store, inv, 48)
        plan.discover()
        self.s3.save(gc.TREND+'status.json', modified=time.time())
        with self.assertRaisesRegex(gc.Unsafe, 'control changed'):
            plan.delete(Counter())
        self.assertFalse(self.s3.deletes)

    def test_raw_only_protects_unselected_frames_and_daily_only_skips_replay(self):
        self.s3.save(path(gc.CHIPS, B), frame(B, reused_from_generation=C))
        self.s3.save(path(gc.RAW, C))
        self.s3.save(path(gc.RAW, D))
        raw = self.scoped('chips_raw')
        self.assertEqual(raw['prefixes'][gc.RAW]['reclaimable']['ids'], [D])
        self.assertIn(path(gc.RAW, C), self.s3.files)
        self.assertIn(path(gc.CHIPS, B), self.s3.files)
        self.s3.reads.clear()
        self.s3.save(path(gc.TREND, B, 'screening.json'), dict(dataset_id=B, source_dataset_id=A))
        self.scoped('chips_daily')
        self.assertNotIn(path(gc.CHIPS, B), self.s3.files)
        self.assertNotIn(path(gc.CHIPS, A), self.s3.reads)
        self.assertIn(path(gc.RAW, C), self.s3.files)
        self.assertIn(self.stale, self.s3.files)

    def test_scoped_published_output_validation_and_unpublished_drafts(self):
        draft = path(gc.TREND, C, 'bundle-01.json')
        self.s3.save(draft, modified=time.time())
        self.assertEqual(self.scoped('trend_volume', apply=False)['prefixes'][gc.TREND]['reclaimable']['ids'], [B])
        for key in (path(gc.TRIANGLES, A, 'bundle-000.json'), path(gc.TRIANGLES, A, 'screening.json')):
            original = self.s3.files.pop(key)
            with self.assertRaises(gc.Unsafe):
                self.scoped('trend_volume,triangles')
            self.s3.files[key] = original
        for prefix in (gc.TREND, gc.TRIANGLES):
            key = path(prefix, A, 'screening.json')
            original = self.s3.files[key]
            self.s3.save(key, b'{', compress=True)
            with self.assertRaisesRegex(gc.Unsafe, 'digest mismatch'):
                self.scoped('trend_volume,triangles')
            self.s3.files[key] = original
        key = gc.TREND+'manifest.json'
        invalid = json.dumps(dict(dataset_id=A, source_dataset_id=A, schema='wrong', rows=[])).encode()
        self.s3.save(path(gc.TREND, A, 'screening.json'), invalid)
        self.s3.save(key, dict(json.loads(self.s3.files[key][0]), screening_sha256=hashlib.sha256(invalid).hexdigest()))
        with self.assertRaises(gc.Unsafe):
            self.scoped('trend_volume')
        self.assertFalse(self.s3.deletes)

    def test_filter_rejects_typos_empty_or_mixed_all(self):
        for names in ((), ('all,trend_volume',), ('chips_raw,',), ('trend_volume', 'trend_volume'), ('chip',)):
            with self.assertRaises(SystemExit):
                self.scoped(*names)
        self.assertEqual(self.scoped('all', apply=False)['prefixes'], self.run_gc()['prefixes'])
        self.assertFalse(self.s3.deletes)

    def test_default_dry_run_disjoint_totals_and_pagination(self):
        with patch('sys.argv', ['gc']):
            self.assertFalse(gc.options().apply)
        self.s3.page_size = 2
        self.s3.save(path(gc.TREND, C, 'screening.json'), dict(dataset_id=C, source_dataset_id=A))
        for key in ['data/2026-12-25.json', 'data/manifest.json', 'data/stocks.json',
                    'collector/checkpoint.tar.gz', 'collector/observations/old.json',
                    gc.RAW + 'repair-2026-12-25/000001.json', 'collector/chips/followup-repair/claim',
                    gc.PROJECTION + 'index-snapshots/' + A + '/sh000001.json',
                    gc.PROJECTION + 'index-raw/foo', gc.PROJECTION + 'index-inputs/foo',
                    path(gc.TREND, C, 'extra/000001.json'), path(gc.CHIPS, D, 'status.json'),
                    path(gc.CHIPS, E, 'lease.json'), path(gc.CYCLE, D, 'analysis.json'),
                    path(gc.SAMPLE, G), 'site-releases/old.json']:
            self.s3.save(key)
        result = self.run_gc()
        self.assertEqual(result['mode'], 'dry-run')
        self.assertFalse(result['changed_controls'])
        self.assertFalse(self.s3.deletes)
        self.assertEqual(sum(v['objects'] for v in result['total'].values()), len(self.s3.files))
        self.assertEqual(sum(v['bytes'] for v in result['total'].values()),
                         sum(len(v[0]) for v in self.s3.files.values()))
        self.assertEqual(result['total']['reclaimable']['objects'], 1)
        self.assertEqual(result['prefixes'][gc.TREND]['reclaimable']['ids'], [B])
        self.assertEqual(result['total']['reclaimable']['GiB'], len(self.s3.files[self.stale][0]) / gc.GIB)
        self.assertNotIn(path(gc.CHIPS, A), self.s3.reads)

    def test_raw_candidates_cache_aliases_reused_slot_and_model(self):
        save = self.s3.save
        save(path(gc.CHIPS, A), frame(reused_from_generation=B, source={
            'same_session_cached_raw_key': path(gc.RAW, C, '000001-aaaaaaaaaaaaaaaa.json'),
            'original_history_raw_key': path(gc.RAW, D),
            'prior_source_raw_key': path(gc.RAW, E), 'archive_base_raw_key': path(gc.RAW, H)}), compress=True)
        save(gc.MODEL + CODE + '.json', dict(security_id=CODE, _source_raw_key=path(gc.RAW, F)), compress=True)
        for gen in (A, B, C, D, E, F, G, H):
            save(path(gc.RAW, gen))
            save(path(gc.RAW, gen, '000001-current-quote.json'))
        save(path(gc.RAW, C, '000001-aaaaaaaaaaaaaaaa.json'))
        plan = self.plan()
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [G])
        self.assertEqual(plan.stats['model_GET'], 1)
        self.assertEqual(plan.stats['frame_GET'], 1)
        self.assertFalse(any(k.startswith(gc.RAW) for k in self.s3.reads))

    def test_only_known_detail_bundles_and_lineage_are_generation_members(self):
        for prefix in (gc.TREND, gc.PROJECTION):
            for number in range(32):
                self.s3.save(path(prefix, B, f'bundle-{number:02d}.json'))
            for name in ('bundle-32.json', 'bundle-000.json', 'bundle-0.json', 'extra/bundle-31.json'):
                self.assertFalse(gc.LAYOUT[prefix].fullmatch(name))
            name = 'screening.json' if prefix == gc.TREND else 'manifest.json'
            self.s3.save(path(prefix, C, name), dict(dataset_id=C, source_dataset_id=A))
            self.s3.save(path(prefix, C, 'bundle-32.json'))
        self.s3.save(path(gc.CHIPS, B, 'raw-lineage.json'))
        plan = self.plan()
        for prefix in (gc.TREND, gc.PROJECTION, gc.CHIPS):
            self.assertEqual(plan.summary()['prefixes'][prefix]['reclaimable']['ids'], [B])
        for prefix in (gc.TREND, gc.PROJECTION):
            self.assertIn('unknown layout', plan.reasons[prefix, C])

    def lineage(self, gen, **changes):
        frames = sorted([key.rsplit('/', 1)[-1][:6], item['ETag']] for key, (_, item) in self.s3.files.items()
                        if key.startswith(f'{gc.CHIPS}{gen}/') and gc.STOCK.fullmatch(key.rsplit('/', 1)[-1]))
        doc = dict(schema='stock.chips.raw-lineage.v1', dataset_id=gen, frames_sha256=sha(frames),
                   raw_generations=[gen], raw_keys=[])
        doc.update(changes)
        doc['sha256'] = sha(doc)
        self.s3.save(path(gc.CHIPS, gen, 'raw-lineage.json'), doc, compress=True)
        if gen == A:
            key = gc.CHIPS + 'manifest.json'
            self.s3.save(key, {**json.loads(self.s3.files[key][0]), 'raw_lineage_sha256': doc['sha256']})
        return doc

    def test_immutable_frame_index_avoids_stock_reads_and_keeps_legacy_fallback(self):
        repair = gc.RAW + 'repair-2026-12-25/000001-aaaaaaaaaaaaaaaa.json'
        self.s3.save(repair)
        self.s3.save(path(gc.CHIPS, A), frame(source={'archive_base_raw_key': path(gc.RAW, D),
                                                     'same_session_cached_raw_key': repair}))
        self.s3.save(path(gc.CHIPS, A, '000002.json'), {**frame(), 'security_id': '000002'})
        self.lineage(A, raw_generations=[A, D], raw_keys=[repair])
        self.s3.save(gc.STATE, dict(dataset_id=B, active_slot=B, previous_slot=C, rows={}))
        self.s3.save(path(gc.CHIPS, B), frame(B, reused_from_generation=E))
        self.lineage(B, raw_generations=[B, E])
        self.s3.save(path(gc.CHIPS, C), frame(C, reused_from_generation=F))
        for gen in (A, B, C, D, E, F, G):
            self.s3.save(path(gc.RAW, gen))
        result = self.run_gc(True)
        self.assertEqual(result['prefixes'][gc.RAW]['reclaimable']['ids'], [G])
        self.assertEqual(result['evidence']['lineage_GET'], 2)
        self.assertEqual(result['evidence']['indexed_frames'], 3)
        self.assertEqual(result['evidence']['non_generation_raw_keys'], 1)
        self.assertEqual(result['evidence']['frame_GET'], 1)
        self.assertEqual([k for k in self.s3.reads if k.startswith(gc.CHIPS)
                          and gc.STOCK.fullmatch(k.rsplit('/', 1)[-1])], [path(gc.CHIPS, C)])
        self.assertIn(repair, self.s3.files)
        self.assertFalse(any(k.startswith(gc.RAW) for k in self.s3.reads))

    def test_runner_lineage_protects_one_hop_base_and_repair_path_without_fetching_frames(self):
        from backend.chips.runner import frame_record, raw_lineage

        repair = gc.RAW + 'repair-2026-12-25/000001-aaaaaaaaaaaaaaaa.json'
        stock = frame(source={'same_session_cached_raw_key': path(gc.RAW, A, '000001-current-quote.json'),
                              'archive_base_raw_key': path(gc.RAW, B), 'original_history_raw_key': repair})
        key = path(gc.CHIPS, A)
        self.s3.save(key, stock, compress=True)
        for raw in (*stock['source'].values(), path(gc.RAW, C)):
            self.s3.save(raw)
        index = raw_lineage(A, {CODE: frame_record(stock, self.s3.files[key][1]['ETag'], None)})
        self.s3.save(path(gc.CHIPS, A, 'raw-lineage.json'), index, compress=True)
        manifest = gc.CHIPS + 'manifest.json'
        self.s3.save(manifest, {**json.loads(self.s3.files[manifest][0]), 'raw_lineage_sha256': index['sha256']})
        plan = self.plan()
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [C])
        self.assertEqual(plan.stats['lineage_GET'], 1)
        self.assertEqual(plan.stats['non_generation_raw_keys'], 1)
        self.assertNotIn(key, self.s3.reads)

    def test_corrupt_incomplete_or_stale_index_blocks_deletion(self):
        self.s3.save(path(gc.RAW, B))
        key = path(gc.CHIPS, A, 'raw-lineage.json')
        for changes in (dict(schema='unknown'), dict(dataset_id=B), dict(raw_generations=[]),
                        dict(raw_generations=[A, 'bad']), dict(raw_keys=[path(gc.RAW, B)]),
                        dict(raw_keys=[gc.RAW + 'repair-2026-12-25/000002.json'])):
            with self.subTest(changes=changes):
                self.lineage(A, **changes)
                with self.assertRaises(gc.Unsafe):
                    self.run_gc(True)
        doc = self.lineage(A, raw_generations=[A, B])
        doc['raw_generations'] = [A]
        self.s3.save(key, doc)
        with self.assertRaisesRegex(gc.Unsafe, 'digest'):
            self.run_gc(True)
        doc['sha256'] = sha({k: v for k, v in doc.items() if k != 'sha256'})
        self.s3.save(key, doc)
        with self.assertRaisesRegex(gc.Unsafe, 'digest'):
            self.run_gc(True)
        self.lineage(A)
        self.s3.save(path(gc.CHIPS, A), frame(reused_from_generation=B), compress=True)
        with self.assertRaisesRegex(gc.Unsafe, 'frame mismatch'):
            self.run_gc(True)
        self.lineage(A)
        self.s3.save(path(gc.CHIPS, A, '000002.json'), {**frame(), 'security_id': '000002'})
        with self.assertRaisesRegex(gc.Unsafe, 'frame mismatch'):
            self.run_gc(True)
        del self.s3.files[key]
        with self.assertRaisesRegex(gc.Unsafe, 'missing published index'):
            self.run_gc(True)
        self.assertFalse(self.s3.deletes)

    def test_shards_protect_raw_sources_and_participate_in_control_revalidation(self):
        for gen in (B, C, D, E):
            self.s3.save(path(gc.RAW, gen))
        self.s3.save(gc.MODEL + CODE + '.json', dict(security_id=CODE, _source_raw_key=path(gc.RAW, B)))
        shard = int(hashlib.sha256(CODE.encode()).hexdigest(), 16) % 64
        key = f'{gc.MODEL_SHARDS}shard-{shard:02d}.json'
        model = dict(security_id=CODE, _source_raw_key=path(gc.RAW, C), _archive_base_key=path(gc.RAW, D))
        doc = dict(schema='stock.chips.model-shard.v1', shard=shard, models={CODE: model})
        self.s3.save(key, doc, compress=True)
        plan = self.plan()
        self.assertFalse(plan.changed_controls())
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [E])
        self.assertEqual(plan.summary()['prefixes'][gc.MODEL_SHARDS]['protected']['objects'], 1)
        self.assertEqual(plan.stats['model_shard_GET'], 1)
        self.assertEqual(self.s3.reads.count(key), 1)
        self.s3.save(key, dict(doc, models={}))
        with self.assertRaisesRegex(gc.Unsafe, 'control changed'):
            plan.delete(Counter())
        for bad in (dict(doc, shard=(shard+1) % 64), dict(doc, models={CODE: {'security_id': '000002'}}),
                    dict(doc, models={CODE: dict(model, _source_raw_key=path(gc.RAW, E, '000002.json'))})):
            with self.subTest(bad=bad):
                self.s3.save(key, bad)
                with self.assertRaises(gc.Unsafe):
                    self.run_gc(True)
        self.assertFalse(self.s3.deletes)

    def test_all_protected_generations_and_independent_publication(self):
        self.publication(C)
        save = self.s3.save
        save(gc.STATE, dict(dataset_id=D, active_slot=D, previous_slot=E, rows={},
                            cache=[path(gc.RAW, B)], quote_refresh_parent_checkpoint=
                            f'{gc.PRIVATE}recovery/{E}-aaaaaaaaaaaa.json'))
        save(f'{gc.PRIVATE}recovery/{E}-aaaaaaaaaaaa.json',
             dict(dataset_id=E, active_slot=E, rows={}, previous_slot=F))
        save(gc.CHIPS + 'status.json', dict(schema='stock.chips.market.status.v1', state='RUNNING', dataset_id=G))
        for gen in (C, D, E, F, G, H):
            save(path(gc.CHIPS, gen), frame(gen, reused_from_generation=I if gen == F else None))
        save(path(gc.CHIPS, H, 'screening.json'), modified=time.time())
        for gen in (B, I, J):
            save(path(gc.RAW, gen))
        plan = self.plan()
        self.assertEqual(plan.summary()['prefixes'][gc.CHIPS]['reclaimable']['ids'], [])
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [J])
        self.assertEqual(plan.stats['frame_GET'], 7)

    def test_chips_paused_worker_timeout_status_is_accepted(self):
        self.s3.save(gc.CHIPS + 'status.json', dict(
            schema='stock.chips.market.status.v1', state='PAUSED_WORKER_TIMEOUT', dataset_id=C))
        self.s3.save(path(gc.CHIPS, C), frame(C))
        self.s3.save(path(gc.RAW, C))
        self.s3.save(path(gc.RAW, D))
        plan = self.plan()
        self.assertEqual(plan.summary()['prefixes'][gc.CHIPS]['reclaimable']['ids'], [])
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [D])
        self.assertIn(gc.CHIPS + 'status.json', plan.reasons[gc.CHIPS, C])

        self.s3.save(gc.CHIPS + 'status.json', dict(
            schema='stock.chips.market.status.v1', state='PAUSED_WORKER_TIMEOUT', dataset_id=None))
        self.assertEqual(self.plan().summary()['prefixes'][gc.CHIPS]['reclaimable']['ids'], [C])

    def test_unlinked_recovery_checkpoint_protects_dependencies_and_detects_drift(self):
        recovery = f'{gc.PRIVATE}recovery/{C}-bbbbbbbbbbbb.json'
        self.s3.save(recovery, dict(dataset_id=C, active_slot=C, previous_slot=D,
                                    rows={CODE: dict(raw=path(gc.RAW, E))}), compress=True)
        self.s3.save(path(gc.CHIPS, C), frame(C))
        self.s3.save(path(gc.CHIPS, D), frame(D, reused_from_generation=F))
        for gen in (C, D, E, F, G):
            self.s3.save(path(gc.RAW, gen))
        plan = self.plan()
        self.assertEqual(plan.summary()['prefixes'][gc.CHIPS]['reclaimable']['ids'], [])
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [G])
        self.assertEqual(self.s3.reads.count(recovery), 1)
        self.assertFalse(plan.changed_controls())

        self.s3.save(recovery, dict(dataset_id=C, active_slot=C, rows={}), compress=True)
        self.assertIn(recovery, plan.changed_controls())
        with self.assertRaisesRegex(gc.Unsafe, 'control changed'):
            plan.delete(Counter())
        self.assertFalse(self.s3.deletes)

        self.s3.reads.clear()
        self.s3.save(gc.STATE, dict(dataset_id=A, active_slot=A, rows={},
                                    quote_refresh_parent_checkpoint=recovery), compress=True)
        self.plan()
        self.assertEqual(self.s3.reads.count(recovery), 1)

        self.s3.reads.clear()
        self.scoped('trend_volume', apply=False)
        self.assertNotIn(recovery, self.s3.reads)

        self.s3.save(f'{gc.PRIVATE}recovery/unexpected.json', dict(dataset_id=C, active_slot=C, rows={}))
        self.s3.reads.clear()
        with self.assertRaises(gc.Unsafe):
            self.plan()
        self.assertNotIn(f'{gc.PRIVATE}recovery/unexpected.json', self.s3.reads)
        del self.s3.files[f'{gc.PRIVATE}recovery/unexpected.json']

        out_of_prefix = 'data/chips/daily/out-of-prefix.json'
        self.s3.save(out_of_prefix, dict(dataset_id=C, active_slot=C, rows={}))
        self.s3.save(gc.STATE, dict(dataset_id=A, active_slot=A, rows={},
                                    quote_refresh_parent_checkpoint=out_of_prefix), compress=True)
        self.s3.reads.clear()
        with self.assertRaises(gc.Unsafe):
            self.plan()
        self.assertNotIn(out_of_prefix, self.s3.reads)
        del self.s3.files[out_of_prefix]
        self.s3.save(gc.STATE, dict(dataset_id=A, active_slot=A, rows={}), compress=True)

        mismatched = f'{gc.PRIVATE}recovery/{C}-cccccccccccc.json'
        self.s3.save(mismatched, dict(dataset_id=D, active_slot=D, rows={}), compress=True)
        with self.assertRaisesRegex(gc.Unsafe, 'recovery identity mismatch'):
            self.plan()
        self.s3.save(gc.STATE, dict(dataset_id=A, active_slot=A, rows={},
                                    quote_refresh_parent_checkpoint=mismatched), compress=True)
        with self.assertRaisesRegex(gc.Unsafe, 'recovery identity mismatch'):
            self.plan()

    def test_projection_previous_transitive_archives_trend_and_frozen_consumers(self):
        save = self.s3.save
        root = dict(schema='stock.golden-projection.daily.manifest.v1', dataset_id=A,
                    source_dataset_id=A, previous_dataset_id=B, archives=[dict(dataset_id=C)])
        save(gc.PROJECTION + 'manifest.json', root)
        for gen in (B, C, D, '31c3b953170dd239'):
            save(path(gc.PROJECTION, gen, 'manifest.json'), dict(dataset_id=gen, source_dataset_id=E,
                 archives=[dict(dataset_id=D)] if gen == C else []))
        save(path(gc.PROJECTION, F, 'batch.json'))
        screen = dict(schema=gc.SCHEMAS[gc.TREND]+'.screen.v1', dataset_id=A, source_dataset_id=G, rows=[])
        save(path(gc.TREND, A, 'screening.json'), screen)
        key = gc.TREND+'manifest.json'
        save(key, dict(json.loads(self.s3.files[key][0]), source_dataset_id=G,
                       screening_sha256=hashlib.sha256(json.dumps(screen).encode()).hexdigest()))
        for gen in (E, G, H, '105823211e44568a', 'c9b4155a3e9c87e4', 'b6b7196f317c4f9f'):
            save(path(gc.CHIPS, gen), frame(gen))
        summary = self.plan().summary()
        self.assertEqual(summary['prefixes'][gc.PROJECTION]['reclaimable']['ids'], [F])
        self.assertEqual(summary['prefixes'][gc.CHIPS]['reclaimable']['ids'], [H])
        self.assertEqual(summary['absent_fixed_chips'], [])

    def test_annotation_history_and_unleased_families(self):
        self.s3.save(gc.ANNOTATIONS + CODE + '.json', dict(schema='stock.golden.annotations.v1',
                     symbol=CODE, drawings=[dict(history=[dict(dataset_id=B)])],
                     reviews=[dict(drawing_snapshot=dict(dataset_id=C), auto_context=dict(dataset_id=D))]))
        plan = self.plan()
        for gen in (B, C, D):
            self.assertIn(gc.ANNOTATIONS + CODE + '.json', plan.reasons[gc.WORKBENCH, gen])
        self.assertEqual(plan.stats['annotations'], 1)

    def test_manifestless_video_space_stock_and_etf_seeds(self):
        for gen in gc.VIDEO_SEEDS:
            self.s3.save(path(gc.PROJECTION, gen), frame(gen, source={
                'same_session_cached_raw_key': path(gc.RAW, B, '000001-current-quote.json'),
                'original_history_raw_key': path(gc.RAW, C)}), compress=True)
        self.s3.save(path(gc.RAW, B, '000001-current-quote.json'))
        self.s3.save(path(gc.RAW, C))
        self.s3.save(path(gc.RAW, D))
        result = self.run_gc(True)
        self.assertEqual(result['evidence']['video_seed_GET'], 2)
        self.assertEqual(result['prefixes'][gc.RAW]['reclaimable']['ids'], [D])
        for gen in gc.VIDEO_SEEDS:
            self.assertIn(path(gc.PROJECTION, gen), self.s3.files)

    def test_incomplete_protected_metadata_or_listing_blocks_gc(self):
        self.s3.save(path(gc.PROJECTION, E), modified=time.time())
        with self.assertRaisesRegex(gc.Unsafe, 'no protected dataset metadata'):
            self.run_gc(True)
        with patch.object(self.s3, 'list_objects_v2', return_value={
                'IsTruncated': True, 'KeyCount': 0}):
            with self.assertRaisesRegex(gc.Unsafe, 'pagination'):
                self.run_gc(True)
        self.assertFalse(self.s3.deletes)

    def test_published_previous_requires_manifest_even_if_batch_exists(self):
        self.s3.save(gc.PROJECTION + 'manifest.json', dict(schema='stock.golden-projection.daily.manifest.v1',
                     dataset_id=A, previous_dataset_id=B, archives=[], source_dataset_id=A))
        for batch in (False, True):
            if batch:
                self.s3.save(path(gc.PROJECTION, B, 'batch.json'), dict(dataset_id=B, source_dataset_id=D))
            with self.assertRaisesRegex(gc.Unsafe, 'missing published manifest'):
                self.run_gc(True)
        self.assertFalse(self.s3.deletes)

    def test_reinventory_reuses_only_identical_frames_and_apply_reads_again(self):
        self.s3.save(path(gc.RAW, B))
        self.s3.save(path(gc.RAW, C))
        self.assertEqual(self.plan().stats['frame_GET'], 1)
        self.assertEqual(self.plan().stats['unchanged_frames'], 1)
        self.s3.save(path(gc.CHIPS, A), frame(reused_from_generation=B))
        fresh = self.plan()
        self.assertEqual(fresh.stats['frame_GET'], 1)
        self.assertEqual(fresh.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [C])
        args = SimpleNamespace(apply=True, min_age_hours=48)
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            actual = gc.run(args, self.store, Counter())
        self.assertEqual(actual['evidence']['frame_GET'], 1)
        self.assertIn(path(gc.RAW, B), self.s3.files)

    def test_short_body_retries_once_only_with_the_same_etag(self):
        key = path(gc.CHIPS, A)
        etag = self.s3.files[key][1]['ETag']
        def truncated():
            obj = self.s3.get_object('test', key)
            obj['Body'] = io.BytesIO(b'{')
            return obj
        with patch.object(self.s3, 'get_object', side_effect=[
                truncated(), self.s3.get_object('test', key)]) as get:
            self.assertEqual(self.store.read(key, etag), frame())
            self.assertEqual([call.kwargs['IfMatch'] for call in get.call_args_list], [etag, etag])
        with patch.object(self.s3, 'get_object', side_effect=[truncated(), truncated()]) as get:
            with self.assertRaisesRegex(gc.Unsafe, 'incomplete read'):
                self.store.read(key, etag)
            self.assertEqual(get.call_count, 2)
        with patch.object(self.s3, 'get_object', return_value=truncated()) as get:
            with self.assertRaisesRegex(gc.Unsafe, 'incomplete read'):
                self.store.read(key)
            self.assertEqual(get.call_count, 1)

    def test_only_decision_relevant_stocks_require_reads(self):
        self.s3.save(path(gc.CHIPS, A, '000002.json'), b'not accessed')
        self.s3.save(path(gc.RAW, A, '000002.json'))
        self.s3.save(path(gc.RAW, B))
        self.s3.save(path(gc.RAW, C, '000003.json'))
        plan = self.plan()
        self.assertEqual(plan.stats['frame_GET'], 1)
        self.assertEqual(plan.summary()['prefixes'][gc.RAW]['reclaimable']['ids'], [B, C])
        self.assertNotIn(path(gc.CHIPS, A, '000002.json'), self.s3.reads)

    def test_age_applies_to_whole_generation_and_longer_grace(self):
        for gen in (B, C):
            self.s3.save(path(gc.TRIANGLES, gen, 'bundle-001.json'))
        self.s3.save(path(gc.TRIANGLES, B, 'screening.json'), modified=time.time() - 50 * 3600)
        self.s3.save(path(gc.TRIANGLES, C, 'screening.json'), modified=time.time() - 20 * 3600)
        self.assertEqual(self.plan().summary()['prefixes'][gc.TRIANGLES]['reclaimable']['ids'], [B])
        self.assertEqual(self.plan(72).summary()['prefixes'][gc.TRIANGLES]['reclaimable']['ids'], [])

    def test_all_missing_controls_fail_before_mutation(self):
        for key in gc.ROOTS:
            with self.subTest(key=key):
                value = self.s3.files.pop(key)
                with self.assertRaises(gc.Unsafe):
                    self.run_gc(True)
                self.s3.files[key] = value
        self.assertFalse(self.s3.deletes)

    def test_corrupt_ambiguous_or_unreadable_input_fails_closed(self):
        for key, body in [(gc.STATE, b'{'), (gc.CHIPS+'status.json', b'{}'),
                          (gc.PROJECTION+'manifest.json', b'{"dataset_id":"a","dataset_id":"b"}'),
                          (gc.PUBLICATION, dict(dataset_id=A)), (gc.ANNOTATIONS+'x.json', b'null'),
                          (gc.STATE, dict(dataset_id=A, active_slot=A, previous_slot='???', rows={}))]:
            with self.subTest(key=key):
                old = self.s3.files.get(key)
                self.s3.save(key, body)
                with self.assertRaises(gc.Unsafe):
                    self.run_gc(True)
                if old:
                    self.s3.files[key] = old
                else:
                    del self.s3.files[key]
        self.s3.save(path(gc.RAW, B))
        self.s3.save(path(gc.CHIPS, A), frame(C))
        with self.assertRaises(gc.Unsafe):
            self.run_gc(True)
        self.assertFalse(self.s3.deletes)

    def test_all_leases_malformed_active_and_access_denied(self):
        for key in gc.LEASES:
            for expiry in (time.time() + 600, 'x', -1, True, float('nan')):
                with self.subTest(key=key, expiry=expiry):
                    self.s3.save(key, {'owner': 'busy', 'expiresAt' if key == gc.ACTIONS else 'expires': expiry})
                    with self.assertRaises(gc.Unsafe):
                        self.run_gc(True)
                    del self.s3.files[key]
        with patch.object(self.s3, 'get_object', side_effect=ClientError({'Error': {'Code': 'AccessDenied'}}, 'GET')):
            with self.assertRaises(ClientError):
                self.store.active_leases()
        self.assertFalse(self.s3.deletes)

    def test_must_complete_discovery_and_revalidate_before_delete(self):
        plan = gc.Plan(self.store, gc.Inventory().scan(self.store), 48)
        with self.assertRaises(gc.Unsafe):
            plan.delete(Counter())
        for key in (gc.STATE, gc.CHIPS+'manifest.json', gc.MODEL+CODE+'.json',
                    gc.ANNOTATIONS+CODE+'.json', gc.LEASES[1]):
            with self.subTest(key=key):
                plan = self.plan()
                old = self.s3.files.get(key)
                self.s3.save(key, {'changed': True})
                with self.assertRaises(gc.Unsafe):
                    plan.delete(Counter())
                if old:
                    self.s3.files[key] = old
                else:
                    del self.s3.files[key]
        self.s3.versioning = 'Suspended'
        with self.assertRaises(gc.Unsafe):
            self.run_gc(True)
        self.assertFalse(self.s3.deletes)

    def test_idempotent_batched_delete_including_stale_raw(self):
        self.s3.save(gc.LEASES[1], {'owner': 'released', 'expires': 0})
        for i in range(2, 1003):
            self.s3.save(path(gc.TREND, B, f'{i:06d}.json'))
        self.s3.save(path(gc.RAW, B))
        original = dict(self.s3.files)
        result = self.run_gc(True)
        self.assertEqual(list(map(len, self.s3.deletes)), [1000, 2, 1])
        self.assertEqual(result['receipt']['confirmed_objects'], 1003)
        self.assertEqual(result['receipt']['confirmed_bytes'], sum(len(original[key][0])
                         for key in original.keys() - self.s3.files.keys()))
        self.assertEqual(self.run_gc(True)['total']['reclaimable']['objects'], 0)
        self.assertEqual(len(self.s3.deletes), 3)

    def test_generation_refresh_or_added_sibling_blocks_entire_group(self):
        for key in (self.stale, path(gc.TREND, B, '000002.json')):
            plan = self.plan()
            self.s3.save(key, modified=time.time())
            with self.assertRaisesRegex(gc.Unsafe, 'membership'):
                plan.delete(Counter())
            self.s3.save(self.stale)
        self.assertFalse(self.s3.deletes)

    def test_partial_response_and_new_lease_stop_further_batches(self):
        self.s3.save(path(gc.RAW, C))
        self.s3.save(path(gc.TREND, B, '000002.json'))
        plan = self.plan()
        self.s3.error = self.stale
        receipt = Counter()
        with self.assertRaisesRegex(gc.Unsafe, 'partial delete'):
            plan.delete(receipt)
        self.assertEqual(receipt['confirmed_objects'], 1)
        self.assertIn(self.stale, self.s3.files)
        self.assertEqual(len(self.s3.deletes), 1)
        self.s3.error = None
        self.s3.after_delete = lambda: self.s3.save(gc.ACTIONS, dict(owner='writer', expiresAt=time.time()+600))
        with self.assertRaises(gc.Unsafe):
            self.run_gc(True)
        self.assertIn(path(gc.RAW, C), self.s3.files)
        self.assertEqual(len(self.s3.deletes), 2)


if __name__ == '__main__':
    unittest.main()
