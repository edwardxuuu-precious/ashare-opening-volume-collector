from datetime import datetime, timedelta, timezone
from pathlib import Path
import os
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import yaml

from tooling import chip_workflow_budget as budget
from tooling import run_chip_bounded as bounded
from tooling import chip_followup_guard as guard


T0 = datetime(2026, 11, 2, 7, 40, tzinfo=timezone.utc)
ENV = {budget.START_ENV: str(int(T0.timestamp()))}


class Deadline(unittest.TestCase):
    def test_setup_and_guard_wait_consume_the_same_source_allowance(self):
        for elapsed, expected in ((12, 265), (22, 255), (100, 177), (275, 2)):
            now = T0 + timedelta(minutes=elapsed)
            result = budget.source_plan(now, 285, ENV)
            self.assertEqual(result['compute_minutes'], expected)
            self.assertLessEqual(elapsed + result['compute_minutes'] + 5, 282)
            self.assertLessEqual(elapsed + result['step_minutes'], 281)
        self.assertEqual(282 + budget.DERIVE_STEP_MINUTES + budget.OUTER_SLACK_MINUTES, 310)

    def test_manual_request_is_capped_and_a_small_request_remains_small(self):
        now = T0 + timedelta(minutes=12)
        self.assertEqual(budget.source_plan(now, 285, ENV)['compute_minutes'], 265)
        self.assertEqual(budget.source_plan(now, 2, ENV)['compute_minutes'], 2)
        with self.assertRaisesRegex(ValueError, 'EXHAUSTED'):
            budget.source_plan(T0 + timedelta(minutes=276), 285, ENV)

    def test_null_sdk_response_preserves_timeout_in_guard_claims_and_cleanup(self):
        from botocore.exceptions import ReadTimeoutError
        from unittest.mock import Mock
        client = Mock()
        client.get_object.side_effect = client.put_object.side_effect = ReadTimeoutError(endpoint_url='offline')
        day = '2026-11-02'
        slot = guard.slot_attempt(dict(as_of=day, automatic_slot='primary'), T0, 'schedule')
        repair = dict(schema='stock.chips.followup-repair.v1', as_of=day, attempts=1, source_dataset_id='a'*16,
                      model_missing_count=1, source_generated_at='2026-11-02T07:42:00Z',
                      collector_progress_at='2026-11-02T07:44:00Z', claimed_at='2026-11-02T07:50:00Z')
        for operation in (lambda: guard.read_metadata(client, 'bucket', 'key'),
                          lambda: bounded.Metadata(client, 'bucket').get('key'),
                          lambda: guard.claim_slot(client, 'bucket', guard.automatic_key(day, 'primary'), slot),
                          lambda: guard.claim_repair(client, 'bucket', guard.repair_key(day), repair)):
            with self.assertRaises(ReadTimeoutError):
                operation()
        self.assertEqual(client.put_object.call_count, 2)

    def test_guard_rechecks_after_claim_latency(self):
        started = T0 + timedelta(minutes=12)
        with patch.dict(os.environ, ENV):
            self.assertEqual(guard.runtime_budget(started, started), 265)
            self.assertEqual(guard.runtime_budget(started, started + timedelta(minutes=2)), 263)
            with self.assertRaisesRegex(ValueError, 'EXHAUSTED'):
                guard.runtime_budget(started, T0 + timedelta(minutes=280))

    def test_supervisor_main_cannot_restore_requested_285_minutes(self):
        now = T0 + timedelta(minutes=12)
        with patch.dict(os.environ, ENV), patch.object(bounded, 'datetime') as clock, \
                patch('sys.argv', ['run_chip_bounded.py', '--bucket', 'INVENTED', '--max-minutes', '285']), \
                patch.object(bounded, 'supervise', return_value=(0, False, True)) as supervise:
            clock.now.return_value = now
            self.assertEqual(bounded.main(), 0)
            command, minutes = supervise.call_args.args
            self.assertEqual(minutes, 265)
            self.assertEqual(command[command.index('--max-minutes') + 1], '265')
            self.assertNotIn('--local-chips-dir', command)

    def test_supervisor_forwards_optional_private_cache_without_changing_deadline(self):
        directory = '/runner temp/chips-123-1'
        argv = ['run_chip_bounded.py', '--bucket', 'INVENTED', '--max-minutes', '285',
                '--as-of', '2026-11-02', '--local-chips-dir', directory]
        with patch.dict(os.environ, ENV), patch.object(bounded, 'datetime') as clock, \
                patch('sys.argv', argv), patch.object(bounded, 'supervise', return_value=(0, False, True)) as supervise:
            clock.now.return_value = T0 + timedelta(minutes=12)
            self.assertEqual(bounded.main(), 0)
            command, minutes = supervise.call_args.args
            self.assertEqual(minutes, 265)
            self.assertEqual(command[-4:], ['--as-of', '2026-11-02', '--local-chips-dir', directory])

    def test_invalid_start_or_exhausted_verifier_never_extends_deadline(self):
        for value in ('', 'nan', '-1', '1.5', str(int(T0.timestamp()) + 31)):
            with self.assertRaises(ValueError):
                budget.source_deadline(T0, {budget.START_ENV: value})
        self.assertEqual(budget.verification_seconds(T0, ENV), 90)
        self.assertEqual(budget.verification_seconds(T0 + timedelta(minutes=281, seconds=40), ENV), 10)
        with self.assertRaisesRegex(ValueError, 'EXHAUSTED'):
            budget.verification_seconds(T0 + timedelta(minutes=282), ENV)

    def test_plan_cli_writes_only_bounded_numeric_outputs(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / 'output'
            with patch.dict(os.environ, {**ENV, 'GITHUB_OUTPUT': str(output)}), \
                    patch.object(budget, 'datetime') as clock, \
                    patch('sys.argv', ['chip_workflow_budget.py', 'source-plan', '--requested', '285']):
                clock.now.return_value = T0 + timedelta(minutes=12)
                clock.fromtimestamp.side_effect = datetime.fromtimestamp
                budget.main()
            self.assertEqual(output.read_text(), 'compute_minutes=265\nstep_minutes=269\n')


class Workflow(unittest.TestCase):
    def setUp(self):
        self.raw = Path('.github/workflows/chips.yml').read_text()
        self.workflow = yaml.load(self.raw, Loader=yaml.BaseLoader)
        self.job = self.workflow['jobs']['chips']
        self.steps = {step.get('id'): step for step in self.job['steps'] if step.get('id')}

    def test_canonical_workflow_keeps_two_group_derivation_and_fixed_schedule(self):
        self.assertEqual(self.job['timeout-minutes'], '350')
        self.assertEqual([x['cron'] for x in self.workflow['on']['schedule']], ['40 7 * * *', '20 13 * * *', '20 18 * * *'])
        command = self.steps['concentration']['run']
        self.assertIn('backend.chips.concentration_publication', command)
        self.assertNotIn('concentration_v2_runner', command)
        self.assertIn('1190s', command)
        self.assertIn('--max-minutes 20', command)
        self.assertNotIn('--reuse-verified-v2', command)
        self.assertEqual(self.steps['concentration']['timeout-minutes'], '21')

    def test_reader_timeouts_are_added_after_source_and_concentration(self):
        self.assertEqual(self.job['concurrency'], {'group': 'stock-chip-writer', 'cancel-in-progress': 'false'})
        self.assertIn('STOCK_LOCAL_CHIPS_DIR=$RUNNER_TEMP/chips-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}',
                      self.steps['budget']['run'])
        ids = list(self.steps)
        self.assertLess(ids.index('source'), ids.index('concentration'))
        minutes = budget.SOURCE_MINUTES + int(self.steps['concentration']['timeout-minutes']) + budget.OUTER_SLACK_MINUTES
        self.assertEqual(minutes, 310)
        for reader in ('golden_projection', 'trend_volume'):
            self.assertGreater(ids.index(reader), ids.index('concentration'))
            step = self.steps[reader]
            self.assertEqual(step['timeout-minutes'], '20')
            self.assertIn(f'python -m backend.{reader}.daily', step['run'])
            self.assertIn('--max-seconds 900 --workers 8', step['run'])
            self.assertEqual(step['env']['STOCK_AS_OF'], '${{ steps.followup.outputs.as_of || inputs.as_of }}')
            self.assertIn('--as-of "$STOCK_AS_OF"', step['run'])
            minutes += int(step['timeout-minutes'])
        self.assertEqual(minutes, int(self.job['timeout-minutes']))
        self.assertLess(minutes * 60, int(self.steps['credentials']['with']['role-duration-seconds']))
        for step_id in ('source', 'concentration', 'golden_projection', 'trend_volume'):
            self.assertIn('--local-chips-dir "$STOCK_LOCAL_CHIPS_DIR"', self.steps[step_id]['run'])
        self.assertNotIn('upload-artifact', self.raw)

    def test_cleanup_is_bounded_and_only_removes_its_own_attempt(self):
        cleanup = self.job['steps'][-1]
        self.assertEqual(cleanup['if'], 'always()')
        self.assertEqual(cleanup['timeout-minutes'], '1')
        with tempfile.TemporaryDirectory(prefix='private test ') as root:
            temp = Path(root)
            for attempt in (1, 2):
                frames = temp / f'chips-42-{attempt}'
                frames.mkdir()
                (frames / 'private.json').touch()
                for suffix in ('', '.tmp'):
                    (temp / f'concentration-two-42-{attempt}.json{suffix}').touch()
            subprocess.run(['bash', '-c', cleanup['run']], check=True,
                           env=dict(os.environ, RUNNER_TEMP=root, GITHUB_RUN_ID='42', GITHUB_RUN_ATTEMPT='2'))
            self.assertEqual(sorted(p.name for p in temp.iterdir()), [
                'chips-42-1', 'concentration-two-42-1.json', 'concentration-two-42-1.json.tmp'])

    def test_setup_has_a_bound_and_source_uses_the_allocated_runtime(self):
        self.assertEqual(self.job['steps'][0]['id'], 'budget')
        setup = ('budget', 'checkout', 'runtime', 'dependencies', 'credentials')
        self.assertEqual(sum(int(self.steps[k]['timeout-minutes']) for k in setup), 12)
        self.assertIn(budget.START_ENV, self.steps['budget']['run'])
        source = self.steps['source']
        self.assertIn('source_budget.outputs.compute_minutes', source['run'])
        self.assertIn('source_budget.outputs.step_minutes', source['timeout-minutes'])
        self.assertIn('verification-seconds', source['run'])

    def test_failed_source_remains_failed_and_recovery_reads_the_actual_publication(self):
        derive = self.steps['concentration']
        condition = derive['if']
        self.assertIn('!cancelled()', condition)
        self.assertIn("inputs.mode != 'probe'", condition)
        for name in ('checkout', 'runtime', 'dependencies', 'credentials'):
            self.assertIn(f"steps.{name}.outcome == 'success'", condition)
        self.assertNotIn('source.outcome', condition)
        self.assertNotIn('followup.outputs.should_run', condition)
        self.assertFalse(any('continue-on-error' in step for step in self.job['steps']))
        self.assertNotIn('--as-of', derive['run'])
        self.assertIn('steps.followup.outputs.should_run', self.steps['source_budget']['if'])
        self.assertIn("inputs.mode != 'derive'", self.steps['source_budget']['if'])
        self.assertIn("inputs.mode != 'derive'", self.steps['followup']['if'])
        self.assertIn('derive', self.workflow['on']['workflow_dispatch']['inputs']['mode']['options'])


if __name__ == '__main__':
    unittest.main()
