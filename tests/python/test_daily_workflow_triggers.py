import ast
from pathlib import Path
import re
import unittest
import yaml


ROOT = Path(__file__).resolve().parents[2]
REPO = 'edwardxuuu-precious/ashare-opening-volume-collector'
WORKFLOWS = {
    'chips.yml': 'DISABLE_CHIPS_UPDATE',
    'trend-volume.yml': 'DISABLE_TREND_VOLUME_UPDATE',
    'golden-projection.yml': 'DISABLE_GOLDEN_PROJECTION_UPDATE',
    'golden.yml': 'DISABLE_GOLDEN_UPDATE',
}


def permits(text, *, event='workflow_run', branch='main', repository=REPO, disabled='', conclusion='success',
            ref='refs/heads/main', automatic_origin=''):
    expression = re.search(r'^    if: >-\n(.*?)^    runs-on:', text, re.M | re.S).group(1)
    values = {
        'inputs.automatic_origin': automatic_origin,
        'github.ref': ref, 'github.event_name': event,
        'github.event.workflow_run.head_branch': branch,
        'github.event.workflow_run.head_repository.full_name': repository,
        'github.event.workflow_run.conclusion': conclusion,
        **{'vars.' + variable: disabled for variable in WORKFLOWS.values()},
    }
    return evaluate_condition(expression, values)


def evaluate_condition(expression, values, *, cancelled=False):
    expression = expression.strip().removeprefix('${{').removesuffix('}}')
    expression = expression.replace('!cancelled()', repr(not cancelled))
    expression = re.sub(r'\b(?:github|vars|inputs|steps|needs)\.[\w.]+', lambda match: repr(values[match[0]]), expression)
    node = ast.parse(' '.join(expression.replace('&&', ' and ').replace('||', ' or ').split()), mode='eval')

    def evaluate(node):
        if isinstance(node, ast.Expression): return evaluate(node.body)
        if isinstance(node, ast.Constant): return node.value
        if isinstance(node, ast.BoolOp):
            return (all if isinstance(node.op, ast.And) else any)(evaluate(value) for value in node.values)
        if isinstance(node, ast.Compare) and len(node.ops) == 1:
            left, right = evaluate(node.left), evaluate(node.comparators[0])
            if isinstance(node.ops[0], ast.Eq): return left == right
            if isinstance(node.ops[0], ast.NotEq): return left != right
        raise AssertionError('Unsupported workflow expression')

    return bool(evaluate(node))


class DailyWorkflowTriggers(unittest.TestCase):
    def test_only_successful_trusted_upstream_runs_trigger_followups(self):
        for filename in WORKFLOWS:
            text = (ROOT / '.github/workflows' / filename).read_text(encoding='utf-8')
            for conclusion in ('success', 'failure', 'cancelled', 'timed_out', 'skipped', None):
                with self.subTest(workflow=filename, conclusion=conclusion):
                    self.assertEqual(permits(text, conclusion=conclusion), conclusion == 'success')
            triggers = yaml.load(text, Loader=yaml.BaseLoader)['on']
            if filename == 'chips.yml':
                self.assertEqual(triggers['workflow_run'], {'workflows': ['Collect opening volume into private storage'],
                                                           'types': ['completed'], 'branches': ['main']})
            else:
                self.assertEqual(set(triggers), {'workflow_call', 'schedule', 'workflow_dispatch'})

    def test_chips_skip_or_failed_job_cannot_fan_out_and_derive_can_catch_up(self):
        text = (ROOT / '.github/workflows/chips.yml').read_text()
        jobs = yaml.load(text, Loader=yaml.BaseLoader)['jobs']
        chips = jobs['chips']
        self.assertEqual(chips['outputs']['published'], '${{ steps.source.outputs.published }}')
        steps = {step.get('id'): step for step in chips['steps']}
        self.assertIn("steps.followup.outputs.should_run == 'true'", steps['source_budget']['if'])
        self.assertIn("steps.source_budget.outcome == 'success'", steps['source']['if'])
        tail = ' '.join(steps['concentration']['if'].split())
        self.assertIn("(inputs.mode == 'derive' || (github.event_name == 'workflow_dispatch' && "
                      "inputs.automatic_origin == '') || steps.followup.outputs.concentration_due == 'true')", tail)
        self.assertEqual(set(jobs), {'chips', 'golden'})
        golden = jobs['golden']
        self.assertEqual(golden['needs'], 'chips')
        self.assertEqual(golden['uses'], './.github/workflows/golden.yml')
        self.assertEqual(golden['permissions'], {'contents': 'read', 'id-token': 'write'})
        for source, concentration, publication, cancelled, eligible in (
            ('success', 'success', 'true', False, True),
            ('success', 'success', '', False, False),
            ('skipped', 'success', '', False, False),
            ('failure', 'success', 'true', False, False),
            ('success', 'failure', 'true', False, False),
            ('success', 'success', 'true', True, False),
        ):
            values = {'steps.source.outcome': source, 'steps.concentration.outcome': concentration,
                      'steps.source.outputs.published': publication}
            ready = evaluate_condition(chips['outputs']['source_complete'], values)
            values.update({'needs.chips.outputs.source_complete': str(ready).lower(),
                           'needs.chips.outputs.published': publication})
            for filename in ('golden-projection.yml', 'trend-volume.yml', 'golden.yml'):
                step = golden if filename == 'golden.yml' else steps[Path(filename).stem.replace('-', '_')]
                # Explicit status check prevents GitHub's implicit success()
                # from suppressing siblings after a downstream reader failure.
                self.assertIn('!cancelled()', step['if'])
                for disabled in ('', 'true'):
                    with self.subTest(filename=filename, source=source, concentration=concentration,
                                      published=publication, cancelled=cancelled, disabled=disabled):
                        env = {**values, 'vars.' + WORKFLOWS[filename]: disabled}
                        self.assertEqual(evaluate_condition(step['if'], env, cancelled=cancelled),
                                         eligible and disabled != 'true')

    def test_automatic_events_keep_stop_branch_and_repository_boundaries(self):
        for filename in WORKFLOWS:
            text = (ROOT / '.github/workflows' / filename).read_text(encoding='utf-8')
            with self.subTest(workflow=filename):
                self.assertTrue(permits(text, event='schedule', conclusion=None))
                if filename == 'chips.yml':
                    self.assertTrue(permits(text, event='workflow_dispatch', automatic_origin='aws-watchdog', conclusion=None))
                    self.assertFalse(permits(text, event='workflow_dispatch', automatic_origin='aws-watchdog', disabled='true'))
                self.assertFalse(permits(text, disabled='true'))
                self.assertFalse(permits(text, event='schedule', disabled='true'))
                self.assertFalse(permits(text, branch='feature'))
                self.assertFalse(permits(text, repository='someone/fork'))
                self.assertFalse(permits(text, ref='refs/heads/feature'))
                self.assertTrue(permits(text, event='workflow_dispatch', disabled='true', conclusion=None))
                self.assertFalse(permits(text, event='workflow_dispatch', ref='refs/heads/feature'))

    def test_canonical_workflows_preserve_fallback_schedules(self):
        for filename in WORKFLOWS:
            text = (ROOT / '.github/workflows' / filename).read_text(encoding='utf-8')
            with self.subTest(workflow=filename):
                self.assertIn('  schedule:', text)
                if filename == 'chips.yml':
                    for cron in ('40 7 * * *', '20 13 * * *', '20 18 * * *'):
                        self.assertIn(f"cron: '{cron}'", text)
                elif filename == 'golden.yml':
                    for cron in ('45 7 * * 1-5', '15 8,9,12 * * 1-5'):
                        self.assertIn(f"cron: '{cron}'", text)
                else:
                    self.assertIn("cron: '40 13,18 * * 1-5'", text)
                    self.assertNotIn('--local-chips-dir', text)


if __name__ == '__main__':
    unittest.main()
