"""All inputs are invented. Exercise the real daily writer, handoff and archive reader."""
import base64
from copy import deepcopy
import gzip
import hashlib
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from botocore.exceptions import ClientError

from backend.chips import runner
from backend.chips.calendar import last_ten
from backend.chips.current_quote import daily_line, overlay
from backend.chips.handoff import local_frames
from backend.chips.history import ImmutableHistoryStore, load_archive, load_history, replay, archive_bytes
from backend.chips.model_shards import ModelShard, shard_id, shard_key
from backend.chips.raw_cache import appended_archive, bind_cache, restore_cache
from test_chip_archive_locator import ArchiveStore, CODE, STOCK, FIRST, SECOND, THIRD, NoSource
from test_chip_current_quote import quote
from test_chip_daily_v1 import DAYS, FakeSource


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def context(day, dataset):
    return dict(slot=dataset, dataset=dataset, days=last_ten(day), as_of=day, owner='invented',
                pools={}, actual_limits={}, execution_identity=runner.implementation_identity(), fresh=True)


def day_quote(day):
    fields = quote()['raw_quote_body'].split('~')
    fields[30] = day.replace('-', '') + '161457'
    body = '~'.join(fields)
    return {**quote(), 'date': day, 'raw_quote_body': body, 'raw_quote_sha256': sha(body.encode()),
            'daily_line': daily_line(CODE, day, body)}


class StorageContracts(unittest.TestCase):
    def test_backdated_run_cannot_roll_back_published_manifest_or_adopt_stale_bootstrap(self):
        store = ArchiveStore()
        key = 'data/chips/daily/manifest.json'
        current = dict(dataset_id=FIRST, as_of='2026-10-19')
        store.put(key, current)
        store.put('collector/chips/state.json', current)
        with patch.object(runner, 'Source', FakeSource):
            with self.assertRaisesRegex(ValueError, 'WOULD_REPLACE_NEWER_BATCH'):
                runner.run(store, as_of='2026-10-16')
            store.put('collector/chips/state.json', dict(dataset_id=SECOND, active_slot=SECOND,
                      execution_identity=runner.implementation_identity(), source_version=FakeSource.VERSION,
                      as_of='2026-10-16', rows={}, stocks=[STOCK]))
            with self.assertRaisesRegex(ValueError, 'WOULD_REPLACE_NEWER_BATCH'):
                runner.run(store, as_of='2026-10-20')
        self.assertEqual(store.data[key], current)
        self.assertEqual(store.writes.count(key), 1)

    def test_raw_put_errors_never_seal_missing_and_lost_ack_resumes_same_dataset(self):
        from botocore.exceptions import ReadTimeoutError
        for code in ('SlowDown', 'AccessDenied', 'timeout'):
            store = ArchiveStore()
            original = store.put
            FakeSource.calls = 0
            def fail(key, value, **kwargs):
                if key.startswith('collector/chips/raw/'):
                    if code == 'timeout':
                        original(key, value, **kwargs)
                        raise ReadTimeoutError(endpoint_url='https://fictional.invalid')
                    raise ClientError({'Error': {'Code': code}}, 'PutObject')
                return original(key, value, **kwargs)
            with self.subTest(code=code), patch.object(runner, 'Source', FakeSource):
                with patch.object(store, 'put', side_effect=fail), self.assertRaises((ClientError, ReadTimeoutError)):
                    runner.run(store, as_of=DAYS[-1], max_minutes=3, workers=1)
                self.assertNotIn('data/chips/daily/manifest.json', store.data)
                dataset = store.data['collector/chips/state.json']['dataset_id']
                result = runner.run(store, as_of=DAYS[-1], max_minutes=3, workers=1)
                self.assertEqual(result['model_ready'], 1)
                self.assertEqual(store.data['data/chips/daily/manifest.json']['dataset_id'], dataset)
                self.assertEqual(FakeSource.calls, 1 if code == 'timeout' else 2)


    def test_one_shard_get_and_conditional_write_for_concurrent_stocks_and_bound_handoff(self):
        codes = [f'{i:06d}' for i in range(1, 1000) if shard_id(f'{i:06d}') == shard_id(CODE)][:8]
        self.assertEqual(len(codes), 8)
        store = ArchiveStore()
        class Source(FakeSource):
            def universe(self):
                return [{**STOCK, 'code': code} for code in codes], []
        with tempfile.TemporaryDirectory() as root, patch.object(runner, 'Source', Source):
            with patch.object(store, 'put', wraps=store.put) as puts:
                result = runner.run(store, as_of=DAYS[-1], max_minutes=3, workers=4, local_chips_dir=root)
            self.assertEqual(result['model_ready'], 8)
            key = shard_key(CODE)
            self.assertEqual(store.reads.count(key), 1)
            self.assertEqual(store.writes.count(key), 1)
            self.assertEqual(set(store.data[key]['models']), set(codes))
            self.assertFalse(any(k.startswith('collector/chips/model/') for k in store.writes))
            manifest = store.data['data/chips/daily/manifest.json']
            dataset = manifest['dataset_id']
            directory = f'data/chips/daily/{dataset}/'
            lineage = directory + 'raw-lineage.json'
            self.assertEqual(store.writes.count(lineage), 1)
            self.assertLess(store.writes.index(lineage), store.writes.index('data/chips/daily/manifest.json'))
            self.assertEqual(store.data[lineage]['sha256'], manifest['raw_lineage_sha256'])
            self.assertEqual(store.data[lineage]['raw_generations'], [dataset])
            self.assertEqual(store.data[lineage]['frames_sha256'], sha(runner.encoded(sorted([c, '1'] for c in codes))))
            for call in puts.call_args_list:
                if call.args[0] in (key, lineage):
                    self.assertTrue(call.kwargs['new'] and call.kwargs['compressed'])
            self.assertEqual(store.data['collector/chips/lease.json']['expires'], 0)
            read = local_frames(root, manifest)
            for code in codes:
                frame_key = directory + code + '.json'
                self.assertNotIn(frame_key, store.reads)
                self.assertNotIn(f'collector/chips/raw/{dataset}/{code}.json', store.reads)
                frame = store.data[frame_key]
                self.assertEqual(read(code), (frame, sha(runner.encoded(frame))))
                self.assertNotIn('_source_template', frame)
            self.assertIsNone(local_frames(root, {**manifest, 'frame_index_sha256': '0'*64})(codes[0]))
            self.assertIsNone(local_frames(root, {**manifest, 'as_of': '2026-10-19'})(codes[0]))
            self.assertIsNone(read('../000001'))
            (Path(root) / dataset / 'index.json').write_bytes(b'{}')
            self.assertIsNone(local_frames(root, manifest)(codes[0]))

    def test_shard_conflict_and_lease_loss_do_not_overwrite_other_models(self):
        store = ArchiveStore()
        original = ModelShard(store, shard_id(CODE))
        original.update(CODE, {'security_id': CODE, 'v': 1})
        original.flush(lambda: None)
        stale = ModelShard(store, shard_id(CODE))
        stale.update(CODE, {'security_id': CODE, 'v': 3})
        original.update(CODE, {'security_id': CODE, 'v': 2})
        original.flush(lambda: None)
        with self.assertRaisesRegex(RuntimeError, 'PRECONDITION_FAILED'):
            stale.flush(lambda: None)
        with self.assertRaisesRegex(RuntimeError, 'LEASE_LOST'):
            stale.flush(lambda: runner._owned(store, 'expired'))
        self.assertEqual(store.data[shard_key(CODE)]['models'][CODE]['v'], 2)
        store.data[shard_key(CODE)]['models'][CODE]['security_id'] = '000574'
        with self.assertRaisesRegex(ValueError, 'MODEL_SHARD_MEMBER'):
            ModelShard(store, shard_id(CODE))

    def test_conflict_reads_back_only_matching_bytes_and_never_replaces_a_frame(self):
        for status in ('PreconditionFailed', '412', 'ConditionalRequestConflict'):
            store = ArchiveStore()
            value = {'dataset_id': FIRST, 'security_id': CODE, 'history': []}
            key = f'data/chips/daily/{FIRST}/{CODE}.json'
            etag = store.put(key, value)
            with patch.object(store, 'put', side_effect=ClientError({'Error': {'Code': status}}, 'PutObject')):
                self.assertEqual(runner.put_immutable(store, key, value, 'DIFFERENT'), etag)
                with self.assertRaisesRegex(RuntimeError, 'DIFFERENT'):
                    runner.put_immutable(store, key, {**value, 'history': ['changed']}, 'DIFFERENT')
            self.assertEqual(store.reads, [key, key])
            self.assertEqual(store.data[key], value)

    def test_fresh_raw_collision_is_terminal_and_resume_reuses_prior_frame(self):
        store = ArchiveStore()
        store.put('collector/chips/lease.json', {'owner': 'invented', 'expires': time.time()+600})
        ctx = context(DAYS[-1], FIRST)
        key = f'collector/chips/raw/{FIRST}/{CODE}.json'
        frame_key = f'data/chips/daily/{FIRST}/{CODE}.json'
        store.put(key, {'unexpected': True})
        with self.assertRaisesRegex(RuntimeError, 'IMMUTABLE_RAW_CONFLICT'):
            runner._calculate(store, FakeSource(), STOCK, ctx)
        self.assertEqual(store.reads.count(key), 1)
        self.assertNotIn(frame_key, store.data)
        self.assertNotIn(frame_key, store.reads)
        store.put(frame_key, {'security_id': CODE, 'dataset_id': FIRST, 'screening_row': {'chip_status': 'READY'}})
        row = runner._calculate(store, NoSource(), STOCK, {**ctx, 'fresh': False})
        self.assertEqual(row['chip_status'], 'READY')
        self.assertEqual(store.reads.count(frame_key), 1)

    def test_transient_after_raw_create_reuses_the_first_bytes_on_retry(self):
        store = ArchiveStore()
        original = store.put
        def lose_response(key, value, **kwargs):
            etag = original(key, value, **kwargs)
            if key.startswith('collector/chips/raw/'):
                raise ConnectionError('INVENTED_LOST_REPLY')
            return etag
        with patch.object(store, 'put', side_effect=lose_response), patch.object(runner, 'Source', FakeSource), \
                patch.object(FakeSource, 'calls', 0):
            result = runner.run(store, as_of=DAYS[-1], max_minutes=3, workers=1)
            self.assertEqual(result['model_ready'], 1)
            self.assertEqual(FakeSource.calls, 1)
        self.assertEqual(sum(key.startswith('collector/chips/raw/') for key in store.writes), 1)
        self.assertEqual(sum(key.startswith('collector/chips/raw/') for key in store.reads), 1)

    def test_real_gzip_and_conditional_headers_on_shards_and_lineage(self):
        storage = runner.Storage.__new__(runner.Storage)
        storage.bucket = 'INVENTED'
        from unittest.mock import Mock
        storage.s3 = Mock()
        storage.s3.put_object.return_value = {'ETag': 'version'}
        for key, condition in ((shard_key(CODE), {'match': 'old'}),
                               (f'data/chips/daily/{FIRST}/raw-lineage.json', {'new': True})):
            storage.put(key, {'data': 'INVENTED'}, compressed=True, **condition)
            args = storage.s3.put_object.call_args.kwargs
            self.assertEqual(args['ContentEncoding'], 'gzip')
            self.assertEqual(json.loads(gzip.decompress(args['Body'])), {'data': 'INVENTED'})
            self.assertEqual(args.get('IfMatch'), condition.get('match'))
            self.assertEqual(args.get('IfNoneMatch'), '*' if condition.get('new') else None)


class HashBoundAppends(unittest.TestCase):
    def seed(self):
        store = ArchiveStore()
        store.put('collector/chips/lease.json', {'owner': 'invented', 'expires': time.time()+600})
        day = '2026-10-16'
        ctx = context(day, FIRST)
        value = {'rc': 0, 'data': {'code': CODE, 'name': STOCK['name'], 'klines': [
            f'{d},4.47,4.47,4.50,4.40,1000,447000,,0,0,3' for d in ctx['days']]},
            'original_source_utf8': '原始输入' * 130, 'confirmed_no_trade_sessions': [],
            'reference_close_method': 'INVENTED'}
        raw = runner.encoded(value)
        receipt = {'sha256': sha(raw), 'provider': 'THS_UNADJUSTED'}
        class Source:
            def history(self, *args):
                return value, deepcopy(receipt), raw
        runner._calculate(store, Source(), STOCK, ctx)
        store.reads.clear()
        return store, raw, receipt

    def append(self, store, day, dataset):
        ctx = context(day, dataset)
        ctx['actual_limits'] = {day: {CODE: day_quote(day)}}
        row = runner._calculate(store, NoSource(), STOCK, ctx)
        self.assertEqual(row['chip_status'], 'READY')
        return store.data[f'data/chips/daily/{dataset}/{CODE}.json']

    def test_two_warm_sessions_no_raw_get_and_replay_uses_one_immutable_base(self):
        store, raw, receipt = self.seed()
        base = f'collector/chips/raw/{FIRST}/{CODE}.json'
        for count, (day, dataset) in enumerate((('2026-10-19', SECOND), ('2026-10-20', THIRD)), 1):
            store.reads.clear()
            frame = self.append(store, day, dataset)
            self.assertFalse(any(k.startswith(('collector/chips/raw/', 'collector/chips/model/',
                                               'data/chips/daily/')) for k in store.reads))
            raw, receipt = overlay(raw, receipt, STOCK, day, day_quote(day))
            key = frame['source']['same_session_cached_raw_key']
            self.assertEqual(key, f'collector/chips/raw/{dataset}/{CODE}-current-quote.json')
            wrapper = store.data[key]
            self.assertNotIn('raw_base64', wrapper)
            self.assertEqual(len(wrapper['append_v1']['lines']), count)
            self.assertEqual(frame['source']['archive_base_raw_key'], base)
            self.assertEqual(store.data[shard_key(CODE)]['models'][CODE]['_archive_base_key'], base)
            self.assertEqual(load_archive(store, 'INVENTED', frame), (raw, key))
            self.assertEqual(store.reads[-2:], [key, base])
            selected = frame['history'][3]['date']
            self.assertEqual(load_history(store, 'INVENTED', dataset, CODE, selected),
                             {**replay(frame, selected, archived_raw=raw), 'input_archive_key': key})
        record = runner.frame_record(frame, 'etag', None)
        self.assertEqual(runner.raw_lineage(THIRD, {CODE: record})['raw_generations'], [FIRST, SECOND, THIRD])
        del store.data[base]
        with self.assertRaisesRegex(ValueError, 'HASH_BOUND_HISTORICAL_SOURCE_UNAVAILABLE'):
            load_archive(store, 'INVENTED', frame)

    def test_invalid_template_and_legacy_cache_each_require_an_authenticated_raw_read(self):
        for legacy in (False, True):
            store, raw, receipt = self.seed()
            model = store.data[shard_key(CODE)]['models'][CODE]
            if legacy:
                del store.data[shard_key(CODE)]
                store.put(f'collector/chips/model/{CODE}.json', {k: v for k, v in model.items()
                          if k not in ('_archive_receipt', '_source_template', '_binding_sha256')})
            else:
                model['_source_template']['original_source_utf8'] += 'damaged'
            frame = self.append(store, '2026-10-19', SECOND)
            self.assertEqual(store.reads.count(f'collector/chips/raw/{FIRST}/{CODE}.json'), 1)
            self.assertEqual(store.reads.count(f'collector/chips/model/{CODE}.json'), int(legacy))
            self.assertEqual(load_archive(store, 'INVENTED', frame)[0],
                             overlay(raw, receipt, STOCK, '2026-10-19', quote())[0])
            store.reads.clear()
            self.append(store, '2026-10-20', THIRD)
            self.assertNotIn(f'collector/chips/model/{CODE}.json', store.reads)

    def test_warm_delta_base_failure_falls_back_only_to_matching_archive(self):
        from botocore.exceptions import ReadTimeoutError
        store, _, _ = self.seed()
        frame = self.append(store, '2026-10-19', SECOND)
        raw, key = load_archive(store, 'INVENTED', frame)
        base = frame['source']['archive_base_raw_key']
        alternate = f'collector/chips/raw/{SECOND}/{CODE}.json'
        full = {'receipt': {'sha256': sha(raw)}, 'raw_base64': base64.b64encode(raw).decode()}
        get = store.get_object
        for error in ('AccessDenied', '403', 'NoSuchKey', '404', 'InternalError', 'timeout'):
            def failing_get(*, Bucket, Key):
                if Key == base:
                    if error == 'timeout':
                        raise ReadTimeoutError(endpoint_url='https://fictional.invalid')
                    raise ClientError({'Error': {'Code': error}}, 'GetObject')
                return get(Bucket=Bucket, Key=Key)
            with self.subTest(error=error), patch.object(store, 'get_object', side_effect=failing_get):
                cache = ImmutableHistoryStore(store)
                store.put(alternate, full)
                if error in ('InternalError', 'timeout'):
                    with self.assertRaises(ReadTimeoutError if error == 'timeout' else ClientError):
                        load_archive(cache, 'INVENTED', frame)
                else:
                    self.assertEqual(load_archive(cache, 'INVENTED', frame), (raw, alternate))
                    del store.data[alternate]
                    with self.assertRaises(ClientError if error in ('403', 'AccessDenied') else ValueError):
                        load_archive(ImmutableHistoryStore(store), 'INVENTED', frame)
        store.data[key]['receipt'] = None
        with self.assertRaisesRegex(ValueError, 'ARCHIVE_INVALID'):
            load_archive(ImmutableHistoryStore(store), 'INVENTED', frame)

    def test_damaged_base_or_short_response_cannot_poison_warm_reads(self):
        store, _, _ = self.seed()
        frame = self.append(store, '2026-10-19', SECOND)
        base = frame['source']['archive_base_raw_key']
        saved = deepcopy(store.data[base])
        store.data[base]['receipt'] = None
        with self.assertRaisesRegex(ValueError, 'HASH_MISMATCH'):
            load_archive(ImmutableHistoryStore(store), 'INVENTED', frame)
        store.data[base] = saved
        cache = ImmutableHistoryStore(store)
        with patch.object(store, 'get_object', return_value=dict(Body=io.BytesIO(b'{}'), ContentLength=20)):
            with self.assertRaisesRegex(OSError, 'INCOMPLETE_READ'):
                cache.get_object(Bucket='INVENTED', Key=base)
        self.assertEqual(cache.size, 0)
        self.assertEqual(load_archive(cache, 'INVENTED', frame), load_archive(store, 'INVENTED', frame))

    def test_invalid_base_and_delta_hashes_and_wrong_stock_are_rejected(self):
        store, _, _ = self.seed()
        frame = self.append(store, '2026-10-19', SECOND)
        key = frame['source']['same_session_cached_raw_key']
        saved = deepcopy(store.data[key])
        for damage, error in (('base_sha256', 'HASH_MISMATCH'), ('lines', 'HASH_MISMATCH'),
                              ('archive_base_raw_key', 'BASE_KEY_MISMATCH')):
            store.data[key] = deepcopy(saved)
            if damage == 'archive_base_raw_key':
                store.data[key]['receipt'][damage] = f'collector/chips/raw/{FIRST}/000574.json'
            else:
                store.data[key]['append_v1'][damage] = ['bad'] if damage == 'lines' else '0'*64
            with self.assertRaisesRegex(ValueError, error):
                load_archive(store, 'INVENTED', frame)
        self.assertNotIn(f'collector/chips/raw/{FIRST}/000574.json', store.reads)
        with self.assertRaisesRegex(ValueError, 'FULL_BASE_REQUIRED'):
            archive_bytes(saved, CODE, frame['source']['sha256'], lambda k: saved)

    def test_opaque_sdk_metadata_stays_exact_and_chain_rebases_after_64(self):
        base = f'collector/chips/raw/{FIRST}/{CODE}.json'
        original = {'rc': 0, 'data': {'code': CODE, 'klines': ['first']},
                    'original_sdk_response': {'fields': ['exact'], 'rows': [['1.000']]}}
        raw = runner.encoded(original)
        full = {'raw_base64': base64.b64encode(raw).decode(), 'receipt': {'sha256': sha(raw)}}
        anchor = (base, sha(raw), 1)
        for i in range(1, 66):
            values = json.loads(raw)
            values['data']['klines'].append(str(i))
            values.update(confirmed_no_trade_sessions=[], current_session_quote_overlay={'date': str(i)})
            updated = runner.encoded(values)
            receipt = {'sha256': sha(updated), 'provider': 'BAOSTOCK_0.9.3'}
            wrapper, anchor = appended_archive(raw, updated, receipt, anchor)
            self.assertEqual(archive_bytes(wrapper, CODE, sha(updated), lambda k: full), updated)
            self.assertEqual('append_v1' in wrapper, i <= 64)
            model = dict(security_id=CODE, _source_history=values['data']['klines'],
                         _source_provider=receipt['provider'], _source_bundle_sha256=sha(updated),
                         _source_raw_key=f'collector/chips/raw/{SECOND}/{CODE}-current-quote.json')
            bind_cache(model, updated, receipt, anchor)
            self.assertEqual(restore_cache(model, CODE)[0], updated)
            raw = updated
        self.assertNotIn('archive_base_raw_key', receipt)
        self.assertNotIn('_archive_base_key', model)
        self.assertIsNone(anchor)
