import _bootstrap
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from backend.detail_bundles import bundle_name
from backend.golden_projection import daily
from test_trend_volume_daily import FakeStore, AS_OF


class UnavailableIndexSource:
    query_count = 0

    def fetch(self, *_):
        raise ConnectionError('FICTIONAL_INDEX_UNAVAILABLE')


class ProjectionDailyTests(unittest.TestCase):
    def run_daily(self, store, **kwargs):
        return daily.run(store, as_of=AS_OF, max_seconds=120, workers=2, progress=None,
                         index_source_factory=UnavailableIndexSource, **kwargs)

    def test_same_chip_digest_skips_screen_and_stocks_but_allows_real_index_recovery(self):
        from test_golden_projection_indices import FictionalIndices
        store = FakeStore()
        screen_key = store.bind_screen()
        initial = self.run_daily(store)
        with patch.object(store, 'get', wraps=store.get) as reads:
            repeat = self.run_daily(store)
        self.assertEqual(repeat['outcome'], 'ALREADY_COMMITTED')
        self.assertEqual([call.args[0] for call in reads.call_args_list
                          if call.args[0].startswith(daily.SOURCE_PREFIX)], [daily.SOURCE_MANIFEST])
        with patch.object(store, 'get', wraps=store.get) as reads:
            recovered = daily.run(store, as_of=AS_OF, max_seconds=120, progress=None,
                                  index_source_factory=lambda: FictionalIndices([], ()))
        self.assertEqual(recovered['outcome'], 'COMMITTED')
        self.assertNotEqual(recovered['index_source_dataset_id'], initial['index_source_dataset_id'])
        self.assertNotEqual(recovered['dataset_id'], initial['dataset_id'])
        self.assertEqual([call.args[0] for call in reads.call_args_list].count(screen_key), 1)
        with patch.object(store, 'get', wraps=store.get) as reads:
            repeat = self.run_daily(store)
        self.assertEqual(repeat['outcome'], 'ALREADY_COMMITTED')
        self.assertNotIn(screen_key, [call.args[0] for call in reads.call_args_list])
        self.assertEqual(repeat['index_source_attempts'], 0)

    def test_corrupt_index_binding_cannot_satisfy_metadata_shortcut(self):
        store = FakeStore()
        store.bind_screen()
        self.run_daily(store)
        current = store.values[daily.PREFIX + 'manifest.json']
        for field in ('dataset_id', 'index_source_dataset_id', 'index_symbols', 'index_total'):
            with self.subTest(field=field), patch.dict(current, {field: None}):
                with self.assertRaisesRegex(ValueError, 'PROJECTION_PUBLICATION_IDENTITY_CONFLICT'):
                    self.run_daily(store)

    def test_complete_universe_published_and_same_input_is_idempotent(self):
        store = FakeStore()
        result = self.run_daily(store)
        self.assertEqual(result['outcome'], 'COMMITTED')
        self.assertEqual(result['universe_total'], 6)
        manifest = store.values[daily.PREFIX + 'manifest.json']
        screen = store.values[daily.PREFIX + result['dataset_id'] + '/screening.json']
        self.assertEqual(len(screen['rows']), 6)
        self.assertEqual(sum(manifest['counts'].values()), 6)
        self.assertEqual(sum(manifest['state_counts'].values()), 6)
        self.assertEqual(screen['rows'][-1]['category'], 'UNKNOWN')
        writes, reads = len(store.writes), store.source_reads
        repeat = self.run_daily(store)
        self.assertEqual(repeat['outcome'], 'ALREADY_COMMITTED')
        self.assertEqual(repeat['source_reads'], store.source_reads - reads)
        self.assertEqual(repeat['new_market_source_requests'], 0)
        self.assertEqual(store.values[daily.PREFIX + 'status.json']['dataset_id'], result['dataset_id'])
        latest_index = store.writes.index(daily.PREFIX + 'manifest.json')
        prefix = daily.PREFIX + result['dataset_id'] + '/'
        for row in screen['rows']:
            self.assertLess(store.writes.index(prefix + bundle_name(row['code'])), latest_index)
            self.assertEqual(store.detail(daily.PREFIX, result['dataset_id'], row['code'])['row'], row)
            self.assertNotIn(prefix + row['code'] + '.json', store.values)
        self.assertGreater(len(store.writes), writes)

    def test_verified_local_chip_handoff_preserves_each_input_digest(self):
        store = FakeStore(('selected', 'watching'))
        with TemporaryDirectory() as folder:
            store.handoff(Path(folder))
            with patch.object(store, 'get', wraps=store.get) as reads:
                result = self.run_daily(store, local_chips_dir=Path(folder))
        self.assertEqual(result['outcome'], 'COMMITTED')
        self.assertFalse(any(call.args[0].startswith(daily.SOURCE_PREFIX)
                             and call.kwargs.get('source') for call in reads.call_args_list))
        for audit in result['input_and_result_identities'][:2]:
            self.assertEqual(audit['source_sha256'], daily.digest(daily.encoded(store.values[audit['source_key']])))

    def with_previous(self, legacy=False):
        prior = FakeStore(('selected', 'watching'))
        for value in prior.values.values():
            value['as_of'] = '2026-10-27'
            if 'history' in value:
                value['history'].pop()
        with patch.object(daily, 'now', return_value='2026-10-27T08:00:00+00:00'):
            published = daily.run(prior, as_of='2026-10-27', max_seconds=120, workers=2, progress=None,
                                  index_source_factory=UnavailableIndexSource)
        store = FakeStore(('selected', 'watching'))
        current = prior.values[daily.PREFIX + 'manifest.json']
        prefix = daily.PREFIX + published['dataset_id'] + '/'
        if legacy:
            current['execution_identity']['files'].pop('detail_bundles.py')
            for audit in published['input_and_result_identities']:
                code = audit['code']
                store.seed(prefix + code + '.json', prior.detail(daily.PREFIX, published['dataset_id'], code))
        else:
            for key, value in prior.values.items():
                if key.startswith(prefix + 'bundle-'):
                    store.seed(key, value)
        store.seed(daily.PREFIX + 'manifest.json', current)
        return store, prefix, published

    def test_previous_projection_reads_each_shard_once_or_legacy_per_stock_with_same_hashes(self):
        for legacy in (False, True):
            with self.subTest(legacy=legacy):
                store, prefix, previous = self.with_previous(legacy)
                with patch.object(store, 'get', wraps=store.get) as reads:
                    result = self.run_daily(store)
                expected = {audit['code']: audit['result_sha256'] for audit in previous['input_and_result_identities']}
                self.assertEqual({audit['code']: audit['previous_result_sha256']
                                  for audit in result['input_and_result_identities']}, expected)
                self.assertCountEqual([call.args[0] for call in reads.call_args_list if call.args[0].startswith(prefix)],
                                      {prefix + (code + '.json' if legacy else bundle_name(code)) for code in expected})
                self.assertEqual(set(expected), {'sh000001', 'sz399006', '000001', '000002'})

    def test_missing_bundle_member_stays_unknown_and_wrong_generation_cannot_be_published(self):
        store, prefix, previous = self.with_previous()
        key = prefix + bundle_name('000001')
        removed = store.values[key]['details'].pop('000001')
        store.seed(prefix + '000001.json', removed)
        with patch.object(store, 'get', wraps=store.get) as reads:
            result = self.run_daily(store)
        self.assertNotIn(prefix + '000001.json', [call.args[0] for call in reads.call_args_list])
        self.assertEqual(store.detail(daily.PREFIX, result['dataset_id'], '000001')['reason_code'],
                         'PREVIOUS_PROJECTION_FRAME_MISSING')
        for member in (False, True):
            store, prefix, previous = self.with_previous()
            bundle = store.values[prefix + bundle_name('000001')]
            target = bundle['details']['000001'] if member else bundle
            target['dataset_id'] = 'f' * 16
            with self.assertRaisesRegex((RuntimeError, ValueError), 'PREVIOUS_PROJECTION'):
                self.run_daily(store)
            self.assertEqual(store.values[daily.PREFIX + 'manifest.json']['dataset_id'], previous['dataset_id'])

    def test_previous_identity_and_date_are_required_for_both_reader_formats(self):
        for legacy in (True, False):
            for field in ('schema', 'dataset_id', 'as_of', 'code'):
                with self.subTest(legacy=legacy, field=field):
                    store, prefix, previous = self.with_previous(legacy)
                    detail = (store.values[prefix + '000001.json'] if legacy else
                              store.values[prefix + bundle_name('000001')]['details']['000001'])
                    detail[field] = '2026-10-26' if field == 'as_of' else 'mismatch'
                    with self.assertRaisesRegex(RuntimeError, 'PREVIOUS_PROJECTION_DETAIL_INVALID'):
                        self.run_daily(store)
                    self.assertEqual(store.values[daily.PREFIX+'manifest.json']['dataset_id'], previous['dataset_id'])
        store, prefix, previous = self.with_previous(True)
        prior = store.values[daily.PREFIX+'manifest.json']
        current = dict(prior, as_of=AS_OF, previous_dataset_id=prior['dataset_id'])
        store.seed(prefix+'manifest.json', dict(prior, schema='wrong'))
        with self.assertRaisesRegex(ValueError, 'PREVIOUS_PROJECTION_PUBLICATION_INVALID'):
            daily.previous_publication(store, current, AS_OF)

    def test_manifest_commit_failure_resumes_exact_immutable_results(self):
        store = FakeStore()
        original = store.put
        fail = [True]

        def write(key, value, **kwargs):
            if key == daily.PREFIX + 'manifest.json' and fail[0]:
                fail[0] = False
                raise RuntimeError('FICTIONAL_COMMIT_INTERRUPTED')
            return original(key, value, **kwargs)

        store.put = write
        with self.assertRaisesRegex(RuntimeError, 'FICTIONAL_COMMIT_INTERRUPTED'):
            self.run_daily(store)
        self.assertNotIn(daily.PREFIX + 'manifest.json', store.values)
        partial = {key: deepcopy(value) for key, value in store.values.items()
                   if key.startswith(daily.PREFIX) and '/'+key.split('/')[-1] not in ('/lease.json', '/status.json')}
        resumed = self.run_daily(store)
        self.assertEqual(resumed['outcome'], 'COMMITTED')
        for key, value in partial.items():
            self.assertEqual(store.values[key], value)

    def test_pending_source_keeps_the_published_manifest(self):
        store = FakeStore()
        self.run_daily(store)
        before = deepcopy(store.values[daily.PREFIX + 'manifest.json'])
        store.values[daily.SOURCE_MANIFEST]['as_of'] = '2026-10-27'
        result = self.run_daily(store)
        self.assertEqual(result['outcome'], 'SOURCE_PENDING')
        self.assertEqual(store.values[daily.PREFIX + 'manifest.json'], before)

    def test_newer_publication_and_live_lease_are_not_overwritten(self):
        store = FakeStore()
        store.seed(daily.PREFIX + 'manifest.json', {'as_of': '2026-10-29'})
        with self.assertRaisesRegex(ValueError, 'ROLL_BACK'):
            self.run_daily(store)
        store = FakeStore()
        store.seed(daily.PREFIX + 'lease.json', {'owner': 'other', 'expires': 10**15})
        before = deepcopy(store.values)
        with self.assertRaisesRegex(RuntimeError, 'WRITER_BUSY'):
            self.run_daily(store)
        self.assertEqual(store.values, before)

    def test_recorded_day_controls_first_effective_session(self):
        self.assertEqual(daily.next_effective_session('2026-10-30', '2026-11-02T06:00:00+00:00'), '2026-11-03')
        self.assertEqual(daily.next_effective_session('2026-10-30', '2026-10-30T10:00:00+00:00'), '2026-11-02')
        self.assertEqual(daily.next_effective_session('2026-11-27', '2026-11-27T10:00:00+00:00'), '2026-11-30')
        self.assertEqual(daily.next_effective_session('2026-12-01', '2026-12-01T10:00:00+00:00'), '2026-12-02')
        self.assertEqual(daily.next_effective_session('2026-12-31', '2026-12-31T10:00:00+00:00'), '2027-01-04')
        with self.assertRaisesRegex(ValueError, 'NEXT_OFFICIAL_SESSION_UNKNOWN'):
            daily.next_effective_session('2027-12-31', '2027-12-31T10:00:00+00:00')

    def test_changed_input_reuses_prior_day_not_same_day_result(self):
        store = FakeStore()
        self.run_daily(store)
        before = deepcopy(store.values[daily.PREFIX + 'manifest.json'])
        changed = deepcopy(store.values[daily.SOURCE_MANIFEST])
        changed['generated_at'] = 'fictional_correction'
        store.seed(daily.SOURCE_MANIFEST, changed)
        result = self.run_daily(store)
        self.assertNotEqual(result['dataset_id'], before['dataset_id'])
        self.assertIsNone(store.values[daily.PREFIX + 'manifest.json']['previous_dataset_id'])

    def test_transport_failure_is_not_frozen_as_an_immutable_unknown(self):
        from botocore.exceptions import EndpointConnectionError
        store = FakeStore()
        original = store.get
        fail = [True]

        def get(key, **kwargs):
            if key.endswith('/000002.json') and key.startswith(daily.SOURCE_PREFIX) and fail[0]:
                fail[0] = False
                raise EndpointConnectionError(endpoint_url='https://fictional.invalid')
            return original(key, **kwargs)

        store.get = get
        with self.assertRaisesRegex(RuntimeError, 'SOURCE_STORAGE_UNAVAILABLE'):
            self.run_daily(store)
        self.assertFalse(any(key.startswith(daily.PREFIX) and key.endswith('/' + bundle_name('000002'))
                             for key in store.values))
        self.assertEqual(self.run_daily(store)['outcome'], 'COMMITTED')

    def test_incomplete_batch_restarted_on_another_day_gets_new_availability(self):
        store = FakeStore()
        original = store.put

        def interrupted(key, value, **kwargs):
            if key == daily.PREFIX + 'manifest.json':
                raise RuntimeError('FICTIONAL_INTERRUPTED')
            return original(key, value, **kwargs)

        store.put = interrupted
        with patch.object(daily, 'now', return_value='2026-10-28T08:00:00+00:00'):
            with self.assertRaisesRegex(RuntimeError, 'FICTIONAL_INTERRUPTED'):
                self.run_daily(store)
        old_batches = {key for key in store.values if key.startswith(daily.PREFIX) and key.endswith('/batch.json')}
        store.put = original
        with patch.object(daily, 'now', return_value='2026-11-02T06:00:00+00:00'):
            result = self.run_daily(store)
        key = daily.PREFIX + result['dataset_id'] + '/batch.json'
        self.assertNotIn(key, old_batches)
        self.assertEqual(store.values[key]['recorded_at'], '2026-11-02T06:00:00+00:00')
        self.assertEqual(store.values[key]['effective_from'], '2026-11-03')


if __name__ == '__main__':
    unittest.main()
