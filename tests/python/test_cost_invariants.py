"""Offline request, trigger and retention contracts. No cloud clients or real feeds."""
import _bootstrap
import ast
import base64
from collections import Counter
from datetime import datetime
import io
import json
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import zipfile

import yaml

import actions_runner
from backend import detail_bundles
from backend.chips import calendar, history, runner
from backend.chips.model_shards import shard_id, shard_key
from backend.golden_projection import daily as projection
from backend.trend_volume import daily as trend
from deploy.actions import dispatcher, package
from scripts import refresh
from tooling import chip_followup_guard as guard
from test_actions_runner import FakeS3, BUCKET, base_members, fixture
from test_chip_archive_locator import ArchiveStore
from test_chip_daily_v1 import DAYS, FakeSource, STOCK
from test_chip_followup_guard import manifest
from test_daily_workflow_triggers import evaluate_condition, REPO
from test_golden_projection_daily import UnavailableIndexSource
from test_trend_volume_daily import FakeStore, AS_OF

ROOT = Path(__file__).resolve().parents[2]
SWITCHES = {
    'collector.yml': 'DISABLE_DAILY_UPDATE', 'chips.yml': 'DISABLE_CHIPS_UPDATE',
    'golden-projection.yml': 'DISABLE_GOLDEN_PROJECTION_UPDATE',
    'trend-volume.yml': 'DISABLE_TREND_VOLUME_UPDATE',
}
DAY = '2026-12-07'
HELD = dict(dataComplete=False, priceDataComplete=True, pendingCount=1, sourceBlockedCount=1,
            sourceBlockedCodes=['920023'], automaticActionableCount=0, unprocessedCount=0,
            retryableCount=0, priceMissing=0, specialStatusUnexplained=1)


def at(stamp):
    return datetime.fromisoformat(stamp + '+08:00')


class WorkflowCosts(unittest.TestCase):
    def test_automatic_jobs_require_enabled_writer_and_success_without_job_fanout(self):
        paths = sorted((ROOT/'.github/workflows').glob('*.yml'))
        self.assertCountEqual([p.name for p in paths], package.WORKFLOWS)
        self.assertEqual(set(package.WORKFLOWS), set(SWITCHES) | {'source-probe.yml'})
        for path in paths:
            workflow = yaml.load(path.read_text(), Loader=yaml.BaseLoader)
            triggers = workflow['on']
            if path.name == 'source-probe.yml':
                self.assertEqual(set(triggers), {'workflow_dispatch'})
                continue
            for name, job in workflow['jobs'].items():
                with self.subTest(workflow=path.name, job=name):
                    self.assertNotIn('needs', job)
                    self.assertNotIn('uses', job)
                    expression = job['if'].replace('== false', '== False')
                    def permits(event, *, disabled='', conclusion='success'):
                        return evaluate_condition(expression, {
                            'github.ref': 'refs/heads/main', 'github.event.repository.private': False,
                            'github.event_name': event, 'inputs.automatic_origin': '',
                            'github.event.workflow_run.conclusion': conclusion,
                            'github.event.workflow_run.head_branch': 'main',
                            'github.event.workflow_run.head_repository.full_name': REPO,
                            'vars.' + SWITCHES[path.name]: disabled,
                        })
                    if 'schedule' in triggers:
                        self.assertTrue(permits('schedule'))
                        self.assertFalse(permits('schedule', disabled='true'))
                    if 'workflow_run' in triggers:
                        self.assertTrue(permits('workflow_run'))
                        for failed in ('failure', 'cancelled', 'skipped', 'timed_out', None):
                            self.assertFalse(permits('workflow_run', conclusion=failed))

    def test_workflow_commands_and_local_imports_are_packaged(self):
        files = set(package.SOURCES)
        self.assertIn('backend/golden_projection/policy.json', files)
        self.assertIn('tooling/build-triangle-daily.mjs', files)
        python = {}
        for name in package.WORKFLOWS:
            workflow = yaml.load((ROOT/'.github/workflows'/name).read_text(), Loader=yaml.BaseLoader)
            for job in workflow['jobs'].values():
                for step in job.get('steps', []):
                    script = step.get('run', '')
                    for module in re.findall(r'\bpython(?:3)?\s+-m\s+((?:backend|tooling)\.[\w.]+)', script):
                        self.assertIn(module.replace('.', '/')+'.py', files, name)
                    for path in re.findall(r'\b(?:backend|tooling|src)/[\w./-]+\.(?:py|mjs|ts|txt)\b', script):
                        self.assertIn(path, files, name)
                    for inline in re.findall(r"""<<['"]?PY['"]?\s*\n(.*?)^PY$""", script, re.M | re.S):
                        python[name] = python.get(name, '') + inline + '\n'

        # Include lazy imports in the packaged runtime, even on paths that
        # an offline entrypoint smoke test does not execute.
        roots = [ROOT, ROOT/'backend', ROOT/'backend/scripts', ROOT/'backend/server']
        for filename in files:
            path = ROOT/filename
            self.assertTrue(path.is_file(), filename)
            if path.suffix in ('.ts', '.mjs'):
                for source in re.findall(r"""from\s+['"](\.[^'"]+)['"]""", path.read_text()):
                    self.assertIn(str((path.parent/source).resolve().relative_to(ROOT)), files, filename)
            elif path.suffix == '.py':
                python[filename] = path.read_text()
        for filename, source_text in python.items():
            path = ROOT/filename
            for node in ast.walk(ast.parse(source_text, filename)):
                if isinstance(node, ast.Import):
                    names = [alias.name for alias in node.names]
                    bases = roots
                elif isinstance(node, ast.ImportFrom):
                    prefix = (node.module + '.') if node.module else ''
                    names = [prefix + alias.name for alias in node.names]
                    if node.module:
                        names.append(node.module)
                    bases = [path.parents[node.level-1]] if node.level else roots
                else:
                    continue
                for module in names:
                    for base in bases:
                        source = base.joinpath(*module.split('.')).with_suffix('.py')
                        if source.is_file():
                            self.assertIn(str(source.relative_to(ROOT)), files, filename)

    def test_chips_primary_collector_wait_contract_and_fallback_cron(self):
        with self.subTest('wait_until'):
            self.assertEqual(dispatcher.PRIMARY_COLLECTOR_WAIT_UNTIL, '17:00')
            self.assertEqual(guard.PRIMARY_COLLECTOR_WAIT_UNTIL, '17:00')
        with self.subTest('price_boundary'):
            self.assertEqual(dispatcher.PRICE_REQUIRED_FROM, guard.PRICE_REQUIRED_FROM)
        with self.subTest('fallback_cron'):
            workflow = yaml.load((ROOT/'.github/workflows/chips.yml').read_text(), Loader=yaml.BaseLoader)
            self.assertEqual([item['cron'] for item in workflow['on']['schedule']],
                             ['0 9 * * *', '20 13 * * *', '20 18 * * *'])

    def test_primary_collector_readiness_parity_between_dispatcher_and_guard(self):
        cases = [
            ('complete_post_price', '2026-10-26',
             dict(dataComplete=True, priceDataComplete=True), True),
            ('complete_pre_price', '2026-09-08',
             dict(dataComplete=True, priceDataComplete=False), True),
            ('price_missing_post_price', '2026-10-26',
             dict(dataComplete=True, priceDataComplete=False), False),
            ('first_pass_only', '2026-10-26',
             dict(dataComplete=False, priceDataComplete=True, firstPassComplete=True,
                  unprocessedCount=0, retryableCount=3, pendingCount=3,
                  sourceBlockedCount=0, automaticActionableCount=3), False),
            ('source_held_post_price', '2026-10-26', HELD, True),
            ('source_held_pre_price', '2026-09-08', HELD, False),
            ('source_held_price_missing', '2026-10-26', dict(HELD, priceDataComplete=False), False),
            ('malformed_bool_unprocessed', '2026-10-26', dict(HELD, unprocessedCount=False), False),
            ('malformed_bool_retryable', '2026-10-26', dict(HELD, retryableCount=False), False),
            ('malformed_bool_actionable', '2026-10-26', dict(HELD, automaticActionableCount=False), False),
            ('malformed_float_unprocessed', '2026-10-26', dict(HELD, unprocessedCount=0.0), False),
            ('malformed_float_retryable', '2026-10-26', dict(HELD, retryableCount=0.0), False),
            ('malformed_float_actionable', '2026-10-26', dict(HELD, automaticActionableCount=0.0), False),
            ('malformed_bool_pending', '2026-10-26', dict(HELD, pendingCount=True, sourceBlockedCount=True), False),
        ]
        for label, day, target, expected in cases:
            with self.subTest(label=label):
                self.assertIs(dispatcher.chip_primary_collector_ready(target, day), expected)
                self.assertIs(guard.collector_target_ready(target, day), expected)


class RetryCosts(unittest.TestCase):
    def test_stalled_catchup_stops_but_durable_progress_reopens(self):
        limit = dispatcher.CATCHUP_FAILURE_LIMIT
        self.assertIs(type(limit), int)
        self.assertTrue(0 < limit <= 5)
        target = dict(dataComplete=False, pendingCount=2, unprocessedCount=0, priceMissing=1)
        status = dict(calendarDates=[DAY], calendarValidThrough='2026-12-31', targets={DAY: target})
        attempt = dict(failures=limit-1, backlog=dispatcher.backlog(target))
        def choose():
            return dispatcher.choose_work(status, 'catchup', at('2026-12-29T07:05'), {'catchup:'+DAY: attempt})
        self.assertEqual(choose()[0]['target_date'], DAY)
        attempt['failures'] += 1
        target.update(lastAttemptedAt='2026-12-29T07:00:00+08:00', retryableCount=1)
        self.assertEqual(choose(), (None, 'catchup_failure_limit'))
        target.update(pendingCount=1, priceMissing=2)
        self.assertEqual(choose(), (None, 'catchup_failure_limit'))
        target.update(priceMissing=1)
        self.assertEqual(choose()[0]['target_date'], DAY)

    def test_stalled_opening_stops_but_durable_progress_reopens(self):
        today = '2026-12-29'
        limit = dispatcher.OPENING_FAILURE_LIMIT
        self.assertIs(type(limit), int)
        self.assertTrue(0 < limit <= 3)
        target = dict(openingComplete=False, openingUnprocessedCount=1, openingMissingCount=2)
        status = dict(calendarDates=[DAY, today], calendarValidThrough='2026-12-31', targets={today: target})
        attempt = dict(failures=limit-1, backlog=dict(openingUnprocessedCount=1, openingMissingCount=2))
        def choose(phase='opening'):
            return dispatcher.choose_work(status, phase, at(today+'T10:05'), {'opening:'+today: attempt})
        self.assertEqual(choose()[0]['phase'], 'opening')
        attempt['failures'] += 1
        target.update(lastAttemptedAt=today+'T10:00:00+08:00', openingRetryableCount=1)
        self.assertEqual(choose('opening'), (None, 'opening_failure_limit'))
        self.assertEqual(choose('watchdog'), (None, 'opening_failure_limit'))
        target.update(openingUnprocessedCount=0, openingMissingCount=3)
        self.assertEqual(choose('opening'), (None, 'opening_failure_limit'))
        target.update(openingUnprocessedCount=0, openingMissingCount=2)
        self.assertEqual(choose('opening')[0]['phase'], 'opening')
        target.update(openingUnprocessedCount=1, openingMissingCount=1)
        self.assertEqual(choose('opening')[0]['phase'], 'opening')

    def test_stalled_close_stops_but_durable_progress_reopens(self):
        today = '2026-12-29'
        limit = dispatcher.CLOSE_FAILURE_LIMIT
        self.assertIs(type(limit), int)
        self.assertTrue(0 < limit <= 5)
        target = dict(dataComplete=False, firstPassComplete=False, unprocessedCount=1, pendingCount=2, priceMissing=1)
        status = dict(calendarDates=[DAY, today], calendarValidThrough='2026-12-31', targets={today: target})
        attempt = dict(failures=limit-1, backlog=dict(unprocessedCount=1, pendingCount=2, priceMissing=1))
        def choose(phase='close'):
            return dispatcher.choose_work(status, phase, at(today+'T16:05'), {'close:'+today: attempt})
        self.assertEqual(choose()[0]['phase'], 'close')
        attempt['failures'] += 1
        target.update(lastAttemptedAt=today+'T16:00:00+08:00', retryableCount=1)
        self.assertEqual(choose('close'), (None, 'close_failure_limit'))
        self.assertEqual(choose('watchdog'), (None, 'close_failure_limit'))
        target.update(unprocessedCount=0, pendingCount=3, priceMissing=1)
        self.assertEqual(choose('close'), (None, 'close_failure_limit'))
        target.update(unprocessedCount=1, pendingCount=1, priceMissing=1)
        self.assertEqual(choose('close')[0]['phase'], 'close')

    def test_successful_exit_rejects_failed_or_timed_out_completed_runs(self):
        for outcome in ('completed', 'no_work', 'validated'):
            with self.subTest(outcome=outcome):
                self.assertFalse(actions_runner.successful_exit(dict(outcome=outcome, workerExitCode=1)))
                self.assertFalse(actions_runner.successful_exit(
                    dict(outcome=outcome, workerExitCode=-9, budgetExhausted=True)))
                self.assertFalse(actions_runner.successful_exit(
                    dict(outcome=outcome, workerExitCode=0, budgetExhausted=True)))
        self.assertFalse(actions_runner.successful_exit(dict(status='completed', workerExitCode=1)))
        self.assertFalse(actions_runner.successful_exit(dict(status='completed', budgetExhausted=True)))
        self.assertTrue(actions_runner.successful_exit(dict(outcome='completed', workerExitCode=0)))

    def test_same_day_catchup_does_not_block_t_plus_1_observation_window(self):
        today, tomorrow = '2026-12-29', '2026-12-30'
        target = dict(dataComplete=False, firstPassComplete=True, unprocessedCount=0, pendingCount=1, priceMissing=0)
        status = dict(calendarDates=[today, tomorrow], calendarValidThrough='2026-12-31', targets={today: target})
        attempts = {'catchup:'+today+':same-day': dict(failures=dispatcher.CATCHUP_FAILURE_LIMIT,
                                                       backlog=dispatcher.backlog(target))}
        self.assertEqual(dispatcher.choose_work(status, 'watchdog', at(today+'T16:05'), attempts),
                         (None, 'catchup_failure_limit'))
        self.assertEqual(dispatcher.choose_work(status, 'watchdog', at(tomorrow+'T07:05'), attempts)[0]['target_date'],
                         today)
        attempts['catchup:'+today] = dict(failures=dispatcher.CATCHUP_FAILURE_LIMIT,
                                          backlog=dispatcher.backlog(target))
        self.assertEqual(dispatcher.choose_work(status, 'watchdog', at(tomorrow+'T07:05'), attempts),
                         (None, 'catchup_failure_limit'))

    def test_evening_and_overnight_cannot_repeat_daily_repair(self):
        day = '2026-12-31'
        published = dict(manifest(day), execution_identity=runner.implementation_identity(),
                         model_ready_count=4, generated_at=day+'T16:00:00+08:00')
        marker = dict(schema='stock.chips.followup-repair.v1', as_of=day, attempts=1,
                      source_dataset_id=published['dataset_id'], model_missing_count=1,
                      source_generated_at=published['generated_at'], collector_progress_at=day+'T17:00:00+08:00',
                      claimed_at=day+'T18:00:00+08:00')
        for slot, stamp in [('evening', day+'T21:20'), ('overnight', '2027-01-01T02:20')]:
            for historical, reason in [(1, 'HISTORICAL_MODEL_INPUT_REQUIRED'),
                                       (0, 'DAILY_MODEL_INPUT_REPAIR_ALREADY_ATTEMPTED')]:
                with self.subTest(slot=slot, reason=reason):
                    published['input_repair'] = dict(schema='stock.chips.input-repair.v1',
                        model_missing_count=1, historical_gap_count=historical)
                    objects = {guard.MANIFEST: published, guard.repair_key(day): marker}
                    claim = Mock(side_effect=AssertionError('unexpected new claim'))
                    result = guard.run_automatic_guard(objects.get, slot, clock=lambda: at(stamp), claim=claim)
                    self.assertEqual((result['as_of'], result['should_run'], result['reason']), (day, 'false', reason))
                    claim.assert_not_called()

    def test_held_history_is_not_an_automatic_target(self):
        now = at('2026-12-08T08:00')
        summary = HELD.copy()
        cache = {'targets': {DAY: {'summary': summary}}}
        legacy = {'pending': {'920023': [DAY]}}
        for phase in ('catchup', 'close'):
            self.assertTrue(dispatcher.source_held(summary))
            self.assertIsNone(refresh.select_target(phase, None, [DAY], cache, legacy, now))
            self.assertEqual(refresh.select_target(phase, DAY, [DAY], cache, legacy, now), DAY)
        self.assertFalse(summary['dataComplete'])
        summary.update(automaticActionableCount=1, priceMissing=1, priceDataComplete=False)
        self.assertEqual(refresh.select_target('catchup', None, [DAY], cache, legacy, now), DAY)
        for outcome in ('no_work', 'incomplete_checkpointed'):
            self.assertFalse(actions_runner.successful_exit(dict(outcome=outcome, workerExitCode=0,
                                                                targetDate=DAY, dataComplete=False)))
        self.assertFalse(actions_runner.successful_exit(dict(outcome='no_work', workerExitCode=1)))
        self.assertFalse(actions_runner.successful_exit(dict(outcome='no_work', budgetExhausted=True)))

    def test_noop_backup_preserves_unresolved_status_without_checkpoint_upload(self):
        for phase, clock in [('catchup', '02:00'), ('catchup', '03:57'), ('catchup', '07:05'), ('close', '08:00')]:
            with self.subTest(phase=phase, clock=clock), TemporaryDirectory() as root:
                client = FakeS3()
                members = base_members()
                members[1][1]['calendarDates'] = [DAY]
                fixture(client, members)
                summary = HELD.copy()
                if clock < '07:00':  # The old live cache still treated this gap as retryable.
                    summary.update(automaticActionableCount=1, sourceBlockedCount=0, retryableCount=1)
                client.set('collector/refresh-state.json', dict(version=1, targets={DAY: dict(summary=summary)}))
                client.set('data/manifest.json', dict(dates=[dict(date=DAY, file=DAY+'.json', total=1,
                    suspended=1, priceMissing=0, specialStatusUnexplained=1, priceDataComplete=True)]))
                client.set('data/collection-status.json', dict(summary, status='paused', targetDate=DAY))
                before = client.objects.copy()
                args = SimpleNamespace(mode='auto', phase=phase, target_date=None, root=root, bucket=BUCKET, max_minutes=20)
                stamp = at('2026-12-08T'+clock)
                with patch.object(actions_runner.worker, 'now', return_value=stamp.isoformat()), \
                     patch.object(actions_runner, 'datetime', wraps=datetime) as time, \
                     patch.object(client, 'get_object', wraps=client.get_object) as reads:
                    time.now.return_value = stamp
                    result = actions_runner.run(args, client, executor=self.fail, minimum_universe=1)
                self.assertEqual((result['outcome'], result['targetDate']), ('no_work', None))
                self.assertTrue(actions_runner.successful_exit(result))
                self.assertFalse(result['workStarted'])
                self.assertEqual(before, client.objects)
                self.assertTrue(all(w['Key'] == actions_runner.LEASE_KEY for w in client.writes))
                if clock < '07:00':
                    reads.assert_not_called()
                    self.assertFalse(client.writes)


class RequestCosts(unittest.TestCase):
    def test_publishers_write_one_detail_object_per_bundle(self):
        # Exercise both actual publishers, including their metadata/status writes.
        # Missing frames also need a published, attributable UNKNOWN detail.
        n = 256
        for service, options in [(trend, {}), (projection, dict(index_source_factory=UnavailableIndexSource))]:
            with self.subTest(service=service.PREFIX), \
                 patch.object(service, 'latest_completed_session', return_value=AS_OF), \
                 patch.object(service, 'now', return_value=AS_OF+'T10:00:00+00:00'):
                store = FakeStore(['selected'] + ['missing'] * (n-1))
                result = service.run(store, as_of=AS_OF, workers=2, progress=None, **options)
                self.assertEqual(result['outcome'], 'COMMITTED')
                prefix = service.PREFIX + result['dataset_id'] + '/'
                codes = [f'{i:06d}' for i in range(1, n+1)]
                if service is projection:
                    codes.extend(projection.INDEX_SYMBOLS)
                expected = {prefix + detail_bundles.bundle_name(code) for code in codes}
                self.assertLessEqual(len(expected), 32)
                self.assertCountEqual([k for k in store.writes if k in expected], expected)
                self.assertCountEqual([code for key in expected for code in store.values[key]['details']], codes)
                self.assertFalse(set(store.writes) & {prefix + code + '.json' for code in codes})
                self.assertLessEqual(len(store.writes), len(expected)+16)
                self.assertLess(len(store.writes), n//4)
                before = len(store.writes)
                repeat = service.run(store, as_of=AS_OF, workers=2, progress=None, **options)
                self.assertEqual(repeat['outcome'], 'ALREADY_COMMITTED')
                self.assertFalse(any(key.startswith(prefix) for key in store.writes[before:]))

    def test_fresh_chips_no_speculative_reads_and_one_flush_per_touched_shard(self):
        codes = [f'{i:06d}' for i in range(1, 2000) if shard_id(f'{i:06d}') < 3][:24]
        expected = {shard_key(code) for code in codes}
        self.assertEqual((len(codes), len(expected)), (24, 3))

        class Source(FakeSource):
            def universe(self):
                return [dict(STOCK, code=code) for code in codes], []

        store = ArchiveStore()
        with patch.object(runner, 'Source', Source):
            result = runner.run(store, as_of=DAYS[-1], max_minutes=3, workers=2)
        self.assertEqual(result['model_ready'], len(codes))
        writes = Counter(store.writes)
        self.assertEqual({k: v for k, v in writes.items() if k.startswith('collector/chips/model')},
                         dict.fromkeys(expected, 1))
        self.assertCountEqual([code for key in expected for code in store.data[key]['models']], codes)
        dataset = store.data['data/chips/daily/manifest.json']['dataset_id']
        for prefix in ('collector/chips/raw/', 'data/chips/daily/'):
            keys = {f'{prefix}{dataset}/{code}.json' for code in codes}
            self.assertTrue(all(writes[k] == 1 for k in keys))
            self.assertFalse(keys.intersection(store.reads))


class StorageAndCalendar(unittest.TestCase):
    def test_versioned_replay_retention_and_inline_template_bound(self):
        raw = (ROOT/'deploy/auth/template.json').read_bytes()
        self.assertLessEqual(len(raw), 51_200)
        template = json.loads(raw)
        self.assertEqual(raw, json.dumps(template, separators=(',', ':'), ensure_ascii=False).encode())
        bucket = template['Resources']['DataBucket']['Properties']
        with patch.object(sys, 'path', [str(ROOT/'deploy/auth'), *sys.path]):
            from deploy.auth.template import resources
        self.assertEqual(bucket, resources['DataBucket']['Properties'])
        self.assertEqual(bucket['VersioningConfiguration']['Status'], 'Enabled')
        rules = bucket['LifecycleConfiguration']['Rules']
        defaults = [r for r in rules if r['Id'] == 'stock-default-old-versions-seven-days']
        self.assertEqual(len(defaults), 1)
        self.assertEqual(defaults[0]['Status'], 'Enabled')
        self.assertEqual(defaults[0]['Prefix'], '')
        self.assertEqual(defaults[0]['NoncurrentVersionExpiration'], {'NoncurrentDays': 7, 'NewerNoncurrentVersions': 5})
        for rule in rules:
            prefix = rule.get('Prefix', '')
            for protected in ('data/', 'collector/chips/raw/'):
                if protected.startswith(prefix) or prefix.startswith(protected):
                    self.assertNotIn('ExpirationInDays', rule, rule['Id'])
                    self.assertNotIn('ExpirationDate', rule, rule['Id'])

    def test_production_and_replay_calendars_agree_through_rollover(self):
        browser = json.loads((ROOT/'src/lib/chip-history-calendar.json').read_text())
        template = json.loads((ROOT/'deploy/auth/template.json').read_bytes())
        code = template['Resources']['Function']['Properties']['Code']['ZipFile']
        payload = re.search(r"_bundle64\.b64decode\('([A-Za-z0-9+/=]+)'\)", code)[1]
        with zipfile.ZipFile(io.BytesIO(base64.b64decode(payload, validate=True))) as archive:
            for name in ('backend/chips/calendar.py', 'backend/chips/history.py'):
                self.assertEqual(archive.read(name).decode(), (ROOT/name).read_text())
        self.assertEqual(browser, json.loads(json.dumps(history.CALENDARS)))
        self.assertEqual(set(history.CALENDAR_SOURCES), set(history.CALENDARS))
        self.assertIs(calendar.CLOSED, calendar.CLOSED_2026)
        for year, size in [(2026, 242), (2027, 243)]:
            self.assertEqual(history.CALENDARS[year], calendar.CLOSURES[year])
            self.assertEqual(history.CALENDAR_SOURCES[year], calendar.YEAR_SOURCES[year][0])
            self.assertEqual(len(calendar.sessions(f'{year}-01-01', f'{year}-12-31')), size)
        self.assertEqual(calendar.sessions('2026-12-31', '2027-01-04'), ['2026-12-31', '2027-01-04'])
        self.assertEqual(history.previous_session('2027-01-04'), '2026-12-31')
        self.assertEqual(calendar.last_ten('2027-01-04'),
                         [f'2026-12-{d}' for d in (21, 22, 23, 24, 25, 28, 29, 30, 31)] + ['2027-01-04'])
