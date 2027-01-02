"""Invented automatic slot and checkpoint fixtures, without external calls."""
import copy
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from datetime import datetime, timedelta
from unittest.mock import patch

from tooling import chip_followup_guard as g
from backend.chips import runner
from backend.server import failure_status
from test_chip_followup_guard import at, Clock, manifest
from test_chip_followup_late_inputs import MarkerClient, partial, collector, marker
from test_chip_daily_v1 import Memory, FakeSource, STOCK, DAYS

DAY = '2026-10-26'


def paused(**changes):
    value = {'schema': 'stock.chips.market.status.v1', 'state': 'PAUSED_BUDGET',
        'as_of': DAY, 'dataset_id': 'b'*16, 'universe_total': 5,
        'scanned_count': 3, 'model_ready_count': 2,
        'updated_at': DAY+'T20:42:00+08:00', 'workflow_run_id': '100'}
    value.update(changes)
    return value


class AutomaticSlots(unittest.TestCase):
    def test_exact_time_and_official_calendar_windows(self):
        for clock, slot, day, action in (
            ('2026-10-26T15:39:59','primary',DAY,'SKIP'),
            ('2026-10-26T15:40:00','primary',DAY,'READY'),
            ('2026-10-26T21:19:59','primary',DAY,'READY'),
            ('2026-10-26T21:20:00','primary',DAY,'SKIP'),
            ('2026-10-26T21:20:00','evening',DAY,'READY'),
            ('2026-10-27T00:00:00','evening',DAY,'SKIP'),
            ('2026-10-27T02:19:59','overnight',DAY,'SKIP'),
            ('2026-10-27T02:20:00','overnight',DAY,'READY'),
            ('2026-10-27T15:40:00','overnight',DAY,'SKIP'),
            ('2026-10-24T07:00:00','overnight','2026-10-23','READY'),
            ('2026-10-25T07:00:00','overnight','2026-10-23','SKIP')):
            with self.subTest(clock=clock,slot=slot):
                result=g.automatic_window(at(clock),slot,day)
                self.assertEqual(result['action'],action)
        for day in ('2026-10-25','2026-10-05'):
            self.assertEqual(g.automatic_window(at(day+'T21:20:00'),'evening',day)['action'],'SKIP')

    def test_invalid_origin_target_and_future_metadata_fail_closed(self):
        for slot,day in (('other',DAY),('primary','2026-02-30'),('evening','2026-10-27')):
            with self.assertRaises(ValueError):g.automatic_window(at(DAY+'T21:30:00'),slot,day)

    def inputs(self, clock, m=None, status=None, lease=None, existing=None):
        reads=[]
        def fetch(key):
            reads.append(key)
            values={g.MANIFEST:m,g.LEASE:lease,g.CHIP_STATUS:status,
                g.automatic_key(DAY,'evening'):existing}
            return values.get(key)
        return fetch,reads

    def test_paused_checkpoint_is_eligible_without_new_collector_input(self):
        clock=Clock(DAY+'T21:30:00')
        m=partial();m['generated_at']=DAY+'T18:35:00+08:00'
        result=g.decide(clock(),m,None,collector(publishedAt=DAY+'T16:30:00+08:00'),
            marker(),chip_status=paused())
        self.assertEqual(result['action'],'RUN')
        self.assertEqual(result['reason'],'PAUSED_CHECKPOINT_CONTINUATION_DUE')
        self.assertEqual(result['automatic_slot'],'evening')
        self.assertNotIn('repair_key',result)

    def test_one_repair_across_primary_collector_evening_and_overnight(self):
        values={g.COLLECTOR_STATUS:collector(publishedAt=DAY+'T15:41:00+08:00')};client=MarkerClient()
        def fetch(key):return values.get(key,client.objects.get(key))
        def claim(key,value):
            operation=g.claim_slot if key.startswith(g.AUTOMATIC_PREFIX) else g.claim_repair
            return operation(client,'INVENTED',key,value)
        primary=g.run_automatic_guard(fetch,'primary',DAY,clock=Clock(DAY+'T15:42:00'),claim=claim)
        self.assertEqual(primary['should_run'],'true')
        m=partial()
        m.update(universe_total=5585,scanned_count=5585,model_ready_count=5576,
                 execution_identity=runner.implementation_identity())
        m['input_repair']['model_missing_count']=9
        values.update({g.MANIFEST:m,g.COLLECTOR_STATUS:collector()})
        self.assertEqual(g.run_guard(fetch,Clock(DAY+'T16:35:00'),claim=claim)['reason'],
                         'TODAY_MODEL_INPUT_REPAIR_DUE')
        m.update(dataset_id='c'*16,active_slot='c'*16,model_ready_count=5579,generated_at=DAY+'T16:50:00+08:00')
        m['input_repair']['model_missing_count']=6
        values[g.COLLECTOR_STATUS]=collector(publishedAt=DAY+'T18:00:00+08:00')
        for slot,moment in (('evening',DAY+'T21:22:00'),('overnight','2026-10-27T02:22:00')):
            for trigger in ('aws-watchdog','schedule'):
                result=g.run_automatic_guard(fetch,slot,DAY,clock=Clock(moment),claim=claim,trigger=trigger)
                self.assertEqual(result['reason'],'DAILY_MODEL_INPUT_REPAIR_ALREADY_ATTEMPTED')
                self.assertEqual((result['should_run'],result['max_minutes']),('false','0'))
        self.assertEqual(set(client.objects),{g.automatic_key(DAY,'primary'),g.repair_key(DAY)})
        values[g.CHIP_STATUS]=paused()
        resume=g.run_automatic_guard(fetch,'evening',DAY,clock=Clock(DAY+'T21:30:00'),claim=claim)
        self.assertEqual(resume['reason'],'PAUSED_CHECKPOINT_CONTINUATION_DUE')

    def test_current_missing_models_do_not_consume_slots_without_progress(self):
        m=dict(partial(),execution_identity=runner.implementation_identity())
        for slot,moment in (('primary',DAY+'T17:00:00'),('evening',DAY+'T21:22:00'),
                            ('overnight','2026-10-27T02:22:00')):
            for upstream in (None,collector(publishedAt=m['generated_at']),collector(targetDate='2026-10-23'),
                             collector(dataComplete=False,priceDataComplete=False)):
                values={g.MANIFEST:m,g.COLLECTOR_STATUS:upstream}
                result=g.run_automatic_guard(values.get,slot,DAY,clock=Clock(moment))
                self.assertEqual(result['should_run'],'false')
        m['input_repair']['historical_gap_count']=1
        fetch,reads=self.inputs(None,m=m)
        result=g.run_automatic_guard(fetch,'evening',DAY,clock=Clock(DAY+'T21:30:00'))
        self.assertEqual(result['reason'],'HISTORICAL_MODEL_INPUT_REQUIRED')
        self.assertEqual(reads,[g.MANIFEST,g.LEASE,g.CHIP_STATUS])

    def test_late_slot_can_claim_new_input_once_even_after_midnight(self):
        for slot,moment in (('evening',DAY+'T21:22:00'),('overnight','2026-10-27T02:22:00')):
            m=dict(partial(),execution_identity=runner.implementation_identity())
            clock=Clock(moment);client=MarkerClient()
            values={g.MANIFEST:m,g.COLLECTOR_STATUS:collector()}
            def fetch(key):return values.get(key,client.objects.get(key))
            def claim(key,attempt):return g.claim_repair(client,'INVENTED',key,attempt)
            result=g.run_automatic_guard(fetch,slot,DAY,clock=clock,claim=claim)
            self.assertEqual(result['reason'],'TODAY_MODEL_INPUT_REPAIR_DUE')
            self.assertEqual(set(client.objects),{g.repair_key(DAY)})
            self.assertEqual(g.run_automatic_guard(fetch,slot,DAY,clock=clock)['should_run'],'false')
            self.assertEqual(len(client.calls),1)

    def test_collector_and_evening_race_share_one_repair_key(self):
        clock=Clock(DAY+'T21:30:00')
        values={g.MANIFEST:dict(partial(),execution_identity=runner.implementation_identity()),
                g.COLLECTOR_STATUS:collector()}
        barrier=threading.Barrier(2);client=MarkerClient()
        def claim(key,attempt):
            barrier.wait(timeout=3)
            return g.claim_repair(client,'INVENTED',key,attempt)
        with ThreadPoolExecutor(max_workers=2) as pool:
            collector_run=pool.submit(g.run_guard,values.get,clock,claim=claim)
            native_run=pool.submit(g.run_automatic_guard,values.get,'evening',DAY,clock=clock,claim=claim)
            results=[collector_run.result(),native_run.result()]
        self.assertEqual(sorted(result['should_run'] for result in results),['false','true'])
        self.assertEqual(set(client.objects),{g.repair_key(DAY)})

    def test_old_invalid_complete_and_committed_checkpoints_do_not_resume(self):
        m=manifest(DAY)
        for change in ({'as_of':'2026-10-23'},{'state':'COMMITTED'},
                {'scanned_count':5},{'dataset_id':'a'*16}):
            self.assertFalse(g.checkpoint_pending(paused(**change),DAY,at(DAY+'T21:30:00'),m))
        for change in ({'schema':'OTHER'},{'scanned_count':True},{'scanned_count':6},
                {'model_ready_count':4},{'updated_at':DAY+'T22:00:00+08:00'}):
            with self.subTest(change=change),self.assertRaises(ValueError):
                g.checkpoint_pending(paused(**change),DAY,at(DAY+'T21:30:00'),m)

    def test_worker_timeout_continues_only_after_confirmed_cleanup(self):
        clock=Clock(DAY+'T21:30:00')
        for cleaned in (True,False,None):
            status=paused(state='PAUSED_WORKER_TIMEOUT',worker_cleanup_complete=cleaned)
            result=g.decide(clock(),partial(),None,collector(publishedAt=DAY+'T16:30:00+08:00'),
                chip_status=status)
            self.assertEqual(result['action']=='RUN',cleaned is True)
            if cleaned is True:self.assertEqual(result['reason'],'PAUSED_CHECKPOINT_CONTINUATION_DUE')
            else:
                self.assertEqual(result['reason'],'WORKER_CLEANUP_NOT_CONFIRMED')
                fetch,_=self.inputs(clock,m=partial(),status=status)
                self.assertEqual(g.run_automatic_guard(fetch,'evening',DAY,clock=clock,
                    claim=lambda *_:self.fail('No claim before confirmed cleanup'))['reason'],
                    'WORKER_CLEANUP_NOT_CONFIRMED')

    def test_duplicate_automatic_slot_has_one_conditional_claim(self):
        clock=Clock(DAY+'T21:30:00');client=MarkerClient()
        fetch,_=self.inputs(clock,m=partial(),status=paused())
        claim=lambda key,value:g.claim_slot(client,'INVENTED',key,value)
        first=g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=claim)
        second=g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=claim)
        self.assertEqual([first['should_run'],second['should_run']],['true','false'])
        self.assertEqual(len(client.objects),1)
        self.assertEqual(client.calls[0]['IfNoneMatch'],'*')
        self.assertEqual(first['max_minutes'],'285')

    def test_concurrent_native_and_aws_wakeup_cannot_compute_twice(self):
        client=MarkerClient();barrier=threading.Barrier(2)
        def one(trigger):
            clock=Clock(DAY+'T21:30:00');fetch,_=self.inputs(clock,m=partial(),status=paused())
            def claim(key,value):
                barrier.wait(timeout=3)
                return g.claim_slot(client,'INVENTED',key,value)
            return g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=claim,trigger=trigger)
        with ThreadPoolExecutor(max_workers=2) as pool:
            values=list(pool.map(one,('schedule','aws-watchdog')))
        self.assertEqual(sorted(v['should_run'] for v in values),['false','true'])
        self.assertEqual(len(client.objects),1)

    def test_followup_pending_uses_slot_and_never_reads_or_reclaims_input_marker(self):
        clock=Clock(DAY+'T21:30:00');client=MarkerClient()
        fetch,reads=self.inputs(clock,m=partial(),status=paused())
        result=g.run_guard(fetch,clock,clock.sleep,lambda key,value:g.claim_slot(client,'INVENTED',key,value))
        self.assertEqual(result['should_run'],'true')
        self.assertNotIn(g.repair_key(DAY),reads)
        self.assertNotIn(g.COLLECTOR_STATUS,reads)
        stored=client.objects[g.automatic_key(DAY,'evening')]
        self.assertEqual(stored['trigger'],'workflow_run')
        fetch,_=self.inputs(clock,m=partial(),status=paused(),existing=stored)
        self.assertEqual(g.run_guard(fetch,clock,clock.sleep,lambda *_:self.fail('Spent slot'))['should_run'],'false')

    def test_paused_same_generation_cannot_hide_terminal_current_manifest(self):
        clock=Clock(DAY+'T21:30:00')
        m=partial();m['dataset_id']=m['active_slot']='b'*16
        self.assertFalse(g.checkpoint_pending(paused(),DAY,clock(),m))

    def test_active_lease_and_terminal_result_never_consume_slot(self):
        clock=Clock(DAY+'T21:30:00')
        def forbidden(*args):self.fail('No slot should be consumed')
        fetch,_=self.inputs(clock,m=partial(),lease={'expires':clock().timestamp()+1})
        self.assertEqual(g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=forbidden)['reason'],
            'CHIP_WRITER_ACTIVE')
        m=manifest(DAY);identity=runner.implementation_identity()
        m.update(operational_complete=True,execution_identity=identity)
        fetch,_=self.inputs(clock,m=m,status={'invalid':'ignored'})
        self.assertEqual(g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=forbidden)['reason'],
            'AUTOMATIC_TARGET_ALREADY_COMPLETE')
        # Zero missing models with non-operational UNKNOWNs must not re-run full scans on evening/overnight slots.
        m['operational_complete']=False
        fetch,_=self.inputs(clock,m=m,status={'invalid':'ignored'})
        self.assertEqual(g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=forbidden)['reason'],
            'AUTOMATIC_TARGET_ALREADY_COMPLETE')
        # Source changes must re-evaluate the old decision under a new slot.
        m['execution_identity']={}
        fetch,_=self.inputs(clock,m=m)
        self.assertEqual(g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=lambda *_:True)['should_run'],'true')

    def test_slot_claim_latency_is_charged_and_clock_rollover_cannot_run(self):
        clock=Clock(DAY+'T21:30:00');fetch,_=self.inputs(clock,m=partial())
        def slow_claim(*args):clock.value+=timedelta(minutes=2);return True
        self.assertEqual(g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=slow_claim)['max_minutes'],'283')
        clock=Clock(DAY+'T23:59:59');fetch,_=self.inputs(clock,m=partial())
        def rollover(*args):clock.value+=timedelta(seconds=2);return True
        with self.assertRaises(ValueError):g.run_automatic_guard(fetch,'evening',DAY,clock=clock,claim=rollover)

    def test_aws_dispatch_requires_explicit_target_and_origin(self):
        cases=[{}, {'automatic_origin':'INVENTED','auto_slot':'evening','as_of':DAY},
            {'automatic_origin':'aws-watchdog','auto_slot':'evening'},
            {'automatic_origin':'aws-watchdog','auto_slot':'other','as_of':DAY}]
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'event.json'
            for inputs in cases:
                path.write_text(json.dumps({'inputs':inputs}),encoding='utf-8')
                with patch.dict(os.environ,{'GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_EVENT_PATH':str(path)}),\
                    patch('sys.argv',['chip_followup_guard.py']),self.assertRaises(ValueError):
                    g.main()

    def test_workflow_runs_automatic_guard_for_both_providers_and_preserves_disable(self):
        source=Path('.github/workflows/chips.yml').read_text(encoding='utf-8')
        self.assertIn("inputs.automatic_origin == '') || vars.DISABLE_CHIPS_UPDATE != 'true'",source)
        self.assertIn("github.event_name != 'workflow_dispatch' || inputs.automatic_origin != ''",source)
        self.assertIn("steps.followup.outputs.should_run == 'true'",source)


class OperationalCompletion(unittest.TestCase):
    def test_terminal_rows_stop_recomputation_without_certifying_catalog(self):
        class CatalogSource(FakeSource):
            def universe(self):
                return [STOCK],[{'provider':'SITE_PUBLISHED_CURRENT_UNIVERSE'}]
        store=Memory()
        with patch.object(runner,'Source',CatalogSource):
            first=runner.run(store,as_of=DAYS[-1],max_minutes=2,workers=1)
            value=store.get(g.MANIFEST)[0]
            self.assertEqual(first['outcome'],'COMMITTED')
            self.assertTrue(value['operational_complete'])
            self.assertFalse(value['calculation_complete'])
            self.assertFalse(value['market_complete'])
            self.assertEqual(value['universe_coverage'],'SITE_CATALOG_UNVERIFIED')
            before=FakeSource.calls
            second=runner.run(store,as_of=DAYS[-1],max_minutes=2,workers=1)
            self.assertEqual(second['outcome'],'ALREADY_COMMITTED')
            self.assertEqual(FakeSource.calls,before)

    def test_conclusive_failure_needs_no_other_unknown_condition(self):
        rows=[{'chip_status':'READY','screen_status':'FAIL','prefilter_status':'UNKNOWN',
            'price_position_status':'FAIL'}]
        self.assertTrue(runner.operational_complete(rows))
        rows[0]['chip_status']='MISSING'
        self.assertFalse(runner.operational_complete(rows))

    def test_terminal_precision_result_is_complete_but_missing_evidence_is_not(self):
        row={'chip_status':'READY','screen_status':'UNKNOWN','prefilter_status':'PASS',
            'price_position_status':'PASS','chip_stability':{'rule_id':g.RULE_ID,'status':'UNKNOWN',
            'reasons':['NATIVE_RESOLUTION_INSUFFICIENT']}}
        self.assertTrue(runner.operational_complete([row]))
        row['chip_stability']['reasons']=['CHIP_HISTORY_INCOMPLETE']
        self.assertFalse(runner.operational_complete([row]))


class PrimaryCollectorWait(unittest.TestCase):
    FIRST_PASS = {
        'targetDate': DAY, 'dataComplete': False, 'priceDataComplete': True,
        'firstPassComplete': True, 'unprocessedCount': 0, 'retryableCount': 3,
        'pendingCount': 3, 'sourceBlockedCount': 0, 'automaticActionableCount': 3,
    }
    HELD = {
        'targetDate': DAY, 'dataComplete': False, 'priceDataComplete': True,
        'pendingCount': 1, 'sourceBlockedCount': 1, 'unprocessedCount': 0,
        'retryableCount': 0, 'automaticActionableCount': 0,
    }

    def run_both(self, objects, moment, claim=None):
        reads = []
        def fetch(key):
            reads.append(key)
            return objects.get(key)
        guard_result = g.run_guard(fetch, Clock(moment), lambda _: None, claim=claim)
        guard_reads = list(reads)
        reads.clear()
        auto_result = g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(moment), claim=claim)
        return (guard_result, guard_reads), (auto_result, list(reads))

    def test_primary_defers_before_1700_while_collector_incomplete_or_first_pass_only(self):
        cases = [
            ('missing', None, None),
            ('incomplete', collector(dataComplete=False, priceDataComplete=False), None),
            ('price_missing', collector(dataComplete=True, priceDataComplete=False), None),
            ('first_pass_only', self.FIRST_PASS, None),
            ('old_status_and_incomplete_refresh', collector(targetDate='2026-10-23'),
             {'targets': {DAY: {'dataComplete': False, 'priceDataComplete': True, 'retryableCount': 2}}}),
            ('today_incomplete_ignores_stale_refresh', self.FIRST_PASS,
             {'targets': {DAY: {'dataComplete': True, 'priceDataComplete': True}}}),
        ]
        for label, col, ref in cases:
            for moment in (DAY+'T15:42:00', DAY+'T15:53:00'):
                with self.subTest(label=label, moment=moment):
                    objects = {g.MANIFEST: manifest('2026-10-23'), g.COLLECTOR_STATUS: col,
                               g.REFRESH_STATUS: ref}
                    def forbidden(*_):
                        self.fail('Waiting primary must not claim slot')
                    (gr, g_reads), (ar, a_reads) = self.run_both(objects, moment, claim=forbidden)
                    for result, reads in ((gr, g_reads), (ar, a_reads)):
                        self.assertEqual(result['action'], 'SKIP')
                        self.assertEqual(result['reason'], 'WAITING_FOR_COLLECTOR_CLOSE')
                        self.assertEqual((result['should_run'], result['max_minutes']), ('false', '0'))
                        self.assertNotIn(g.automatic_key(DAY, 'primary'), reads)
                        self.assertFalse(g.concentration_due(result, manifest(DAY),
                                                             lambda k: self.fail('Unexpected probe ' + k)))
                    if label == 'today_incomplete_ignores_stale_refresh':
                        self.assertNotIn(g.REFRESH_STATUS, g_reads)
                        self.assertNotIn(g.REFRESH_STATUS, a_reads)

    def test_primary_runs_before_1700_once_collector_ready_via_status_refresh_or_source_held(self):
        scenarios = [
            ('collection_status_complete', collector(), None, False),
            ('refresh_targets_fallback_after_older_catchup', collector(targetDate='2026-10-23'),
             {'targets': {DAY: {'dataComplete': True, 'priceDataComplete': True}}}, True),
            ('refresh_targets_fallback_when_status_missing', None,
             {'targets': {DAY: {'dataComplete': True, 'priceDataComplete': True}}}, True),
            ('refresh_top_level_target_date_fallback', collector(targetDate='2026-10-23'),
             {'targetDate': DAY, 'dataComplete': True, 'priceDataComplete': True}, True),
            ('source_held_with_complete_prices', self.HELD, None, False),
            ('refresh_source_held_fallback', collector(targetDate='2026-10-23'),
             {'targets': {DAY: self.HELD}}, True),
        ]
        for label, col, ref, expects_refresh_read in scenarios:
            for mode in ('workflow_run', 'schedule'):
                with self.subTest(label=label, mode=mode):
                    client = MarkerClient()
                    objects = {g.MANIFEST: manifest('2026-10-23'), g.COLLECTOR_STATUS: self.FIRST_PASS}
                    reads = []
                    def fetch(key):
                        reads.append(key)
                        return objects.get(key, client.objects.get(key))
                    def claim(key, value):
                        return g.claim_slot(client, 'INVENTED', key, value)
                    early = (g.run_guard(fetch, Clock(DAY+'T15:42:00'), claim=claim) if mode == 'workflow_run'
                             else g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(DAY+'T15:42:00'), claim=claim))
                    self.assertEqual(early['reason'], 'WAITING_FOR_COLLECTOR_CLOSE')
                    self.assertFalse(client.objects)
                    reads.clear()
                    objects[g.COLLECTOR_STATUS] = col
                    objects[g.REFRESH_STATUS] = ref
                    ready = (g.run_guard(fetch, Clock(DAY+'T15:59:00'), claim=claim) if mode == 'workflow_run'
                             else g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(DAY+'T15:59:00'), claim=claim))
                    self.assertEqual(ready['should_run'], 'true')
                    self.assertEqual(set(client.objects), {g.automatic_key(DAY, 'primary')})
                    self.assertEqual(g.REFRESH_STATUS in reads, expects_refresh_read)
                    repeat = (g.run_guard(fetch, Clock(DAY+'T16:05:00'), claim=claim) if mode == 'workflow_run'
                              else g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(DAY+'T16:05:00'), claim=claim))
                    self.assertEqual(repeat['reason'], 'AUTOMATIC_SLOT_ALREADY_ATTEMPTED')
                    self.assertEqual(len(client.calls), 1)

    def test_primary_falls_back_at_1700_when_collector_stalls(self):
        for mode in ('workflow_run', 'schedule'):
            with self.subTest(mode=mode):
                client = MarkerClient()
                objects = {g.MANIFEST: manifest('2026-10-23'),
                           g.COLLECTOR_STATUS: collector(dataComplete=False, priceDataComplete=False)}
                reads = []
                def fetch(key):
                    reads.append(key)
                    return objects.get(key, client.objects.get(key))
                def claim(key, value):
                    return g.claim_slot(client, 'INVENTED', key, value)
                before = (g.run_guard(fetch, Clock(DAY+'T16:59:00'), claim=claim) if mode == 'workflow_run'
                          else g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(DAY+'T16:59:00'), claim=claim))
                self.assertEqual(before['reason'], 'WAITING_FOR_COLLECTOR_CLOSE')
                self.assertFalse(client.objects)
                reads.clear()
                fallback = (g.run_guard(fetch, Clock(DAY+'T17:00:00'), claim=claim) if mode == 'workflow_run'
                            else g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(DAY+'T17:00:00'), claim=claim))
                self.assertEqual(fallback['should_run'], 'true')
                self.assertEqual(set(client.objects), {g.automatic_key(DAY, 'primary')})
                self.assertNotIn(g.COLLECTOR_STATUS, reads)
                self.assertNotIn(g.REFRESH_STATUS, reads)

    def test_paused_checkpoint_resumes_before_1700_while_fresh_scan_waits_for_collector(self):
        moment = DAY+'T15:50:00'
        incomplete = collector(dataComplete=False, priceDataComplete=False)
        fresh_objects = {g.MANIFEST: manifest('2026-10-23'), g.COLLECTOR_STATUS: incomplete}
        (gr, _), (ar, _) = self.run_both(fresh_objects, moment, claim=lambda *_: self.fail('Fresh scan must wait'))
        self.assertEqual((gr['reason'], ar['reason']),
                         ('WAITING_FOR_COLLECTOR_CLOSE', 'WAITING_FOR_COLLECTOR_CLOSE'))
        for checkpoint in (
            paused(updated_at=DAY+'T15:45:00+08:00'),
            paused(state='PAUSED_WORKER_TIMEOUT', worker_cleanup_complete=True, updated_at=DAY+'T15:45:00+08:00'),
        ):
            with self.subTest(state=checkpoint['state']):
                objects = {g.MANIFEST: manifest('2026-10-23'), g.CHIP_STATUS: checkpoint,
                           g.COLLECTOR_STATUS: incomplete}
                (gr, g_reads), (ar, a_reads) = self.run_both(objects, moment, claim=lambda *_: True)
                for result, reads in ((gr, g_reads), (ar, a_reads)):
                    self.assertEqual(result['should_run'], 'true')
                    self.assertEqual(result['reason'], 'PAUSED_CHECKPOINT_CONTINUATION_DUE')
                    self.assertNotIn(g.COLLECTOR_STATUS, reads)
                    self.assertNotIn(g.REFRESH_STATUS, reads)

    def test_restore_failure_banner_falls_through_to_refresh_status(self):
        previous = {
            'id': 'actions-run-1', 'completedStocks': 5, 'totalStocks': 5,
            'latestDate': '2026-10-23', 'updatedAt': '2026-10-23T16:00:00+08:00',
            'latestPublishedDate': '2026-10-23', 'fullyPublishedAt': '2026-10-23T16:00:00+08:00',
        }
        banner = failure_status._failure_status(previous, DAY + 'T15:35:00+08:00')
        self.assertNotIn('targetDate', banner)
        moment = DAY + 'T15:55:00'
        with self.subTest('refresh_ready'):
            objects = {
                g.MANIFEST: manifest('2026-10-23'),
                g.COLLECTOR_STATUS: banner,
                g.REFRESH_STATUS: {'targets': {DAY: {'dataComplete': True, 'priceDataComplete': True}}},
            }
            (gr, g_reads), (ar, a_reads) = self.run_both(objects, moment, claim=lambda *_: True)
            for result, reads in ((gr, g_reads), (ar, a_reads)):
                self.assertEqual(result['should_run'], 'true')
                self.assertIn(g.REFRESH_STATUS, reads)
        with self.subTest('refresh_missing_or_incomplete'):
            for ref in (None, {'targets': {DAY: {'dataComplete': False, 'priceDataComplete': True}}}):
                objects = {g.MANIFEST: manifest('2026-10-23'), g.COLLECTOR_STATUS: banner, g.REFRESH_STATUS: ref}
                (gr, g_reads), (ar, a_reads) = self.run_both(
                    objects, moment, claim=lambda *_: self.fail('Waiting primary must not claim slot'))
                for result, reads in ((gr, g_reads), (ar, a_reads)):
                    self.assertEqual(result['reason'], 'WAITING_FOR_COLLECTOR_CLOSE')
                    self.assertEqual(result['should_run'], 'false')
                    self.assertIn(g.REFRESH_STATUS, reads)

    def test_primary_clock_rollover_during_status_fetch_falls_through_at_1700(self):
        for mode in ('workflow_run', 'schedule'):
            with self.subTest(mode=mode):
                clock = Clock(DAY + 'T16:59:59')
                client = MarkerClient()
                objects = {
                    g.MANIFEST: manifest('2026-10-23'),
                    g.COLLECTOR_STATUS: self.FIRST_PASS,
                }
                def fetch(key):
                    if key == g.COLLECTOR_STATUS:
                        clock.value += timedelta(seconds=2)
                    return objects.get(key, client.objects.get(key))
                def claim(key, value):
                    return g.claim_slot(client, 'INVENTED', key, value)
                result = (g.run_guard(fetch, clock, claim=claim) if mode == 'workflow_run'
                          else g.run_automatic_guard(fetch, 'primary', DAY, clock=clock, claim=claim))
                self.assertEqual(result['should_run'], 'true')
                self.assertEqual(set(client.objects), {g.automatic_key(DAY, 'primary')})

    def test_malformed_collector_or_refresh_status_fails_closed_before_1700(self):
        moment = DAY+'T15:50:00'
        bad_collector = [
            [], {'targetDate': '2026-02-30'}, {'targetDate': None},
            {'targetDate': None, 'phase': 'restore', 'exitReason': 'restore_failed'},
            {'targetDate': DAY, 'dataComplete': 'true'},
            {'targetDate': '2026-10-23', 'priceDataComplete': 1},
        ]
        for bad in bad_collector:
            with self.subTest(collector=bad):
                reads = []
                def fetch(key):
                    reads.append(key)
                    if key == g.MANIFEST: return manifest('2026-10-23')
                    if key == g.COLLECTOR_STATUS: return bad
                    if key == g.REFRESH_STATUS: self.fail('Must fail before reading refresh status')
                    return None
                for fn in (lambda: g.run_guard(fetch, Clock(moment), claim=lambda *_: self.fail('No claim')),
                           lambda: g.run_automatic_guard(fetch, 'primary', DAY, clock=Clock(moment),
                                                         claim=lambda *_: self.fail('No claim'))):
                    reads.clear()
                    with self.assertRaises(ValueError):
                        fn()
                    self.assertEqual(reads, [g.MANIFEST, g.LEASE, g.CHIP_STATUS, g.COLLECTOR_STATUS])
        bad_refresh = [
            [], {'targets': []}, {'targets': None}, {'targets': {DAY: 'bad'}},
            {'targets': {DAY: {'dataComplete': 'true'}}},
            {'targets': {DAY: {'priceDataComplete': 1}}},
            {'targetDate': '2026-02-30'},
        ]
        for bad in bad_refresh:
            with self.subTest(refresh=bad):
                objects = {g.MANIFEST: manifest('2026-10-23'),
                           g.COLLECTOR_STATUS: collector(targetDate='2026-10-23'),
                           g.REFRESH_STATUS: bad}
                for fn in (lambda: g.run_guard(objects.get, Clock(moment), claim=lambda *_: self.fail('No claim')),
                           lambda: g.run_automatic_guard(objects.get, 'primary', DAY, clock=Clock(moment),
                                                         claim=lambda *_: self.fail('No claim'))):
                    with self.assertRaises(ValueError):
                        fn()

    def test_schedule_main_accepts_1700_fallback_cron_and_rejects_old_1540_cron(self):
        moment = at(DAY+'T17:00:00')
        class FixedDateTime(datetime):
            @classmethod
            def now(cls, tz=None):
                return moment.astimezone(tz) if tz else moment.replace(tzinfo=None)
        with tempfile.TemporaryDirectory() as directory:
            event_path = Path(directory) / 'event.json'
            output_path = Path(directory) / 'output.txt'
            env = {'GITHUB_EVENT_NAME': 'schedule', 'GITHUB_EVENT_PATH': str(event_path),
                   'STOCK_BUCKET': 'INVENTED', 'GITHUB_OUTPUT': str(output_path)}
            event_path.write_text(json.dumps({'schedule': '40 7 * * *'}), encoding='utf-8')
            with patch.dict(os.environ, env), patch('sys.argv', ['chip_followup_guard.py']), \
                    patch.object(g, 'datetime', FixedDateTime), patch('boto3.client', return_value=object()), \
                    patch.object(g, 'read_metadata', return_value=None), \
                    patch.object(g, 'claim_slot', return_value=True), redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(ValueError, 'UNTRUSTED_CHIP_SCHEDULE'):
                    g.main()
            event_path.write_text(json.dumps({'schedule': '0 9 * * *'}), encoding='utf-8')
            output_path.write_text('', encoding='utf-8')
            with patch.dict(os.environ, env), patch('sys.argv', ['chip_followup_guard.py']), \
                    patch.object(g, 'datetime', FixedDateTime), patch('boto3.client', return_value=object()), \
                    patch.object(g, 'read_metadata', return_value=None), \
                    patch.object(g, 'claim_slot', return_value=True), redirect_stdout(io.StringIO()):
                g.main()
            outputs = dict(line.split('=', 1) for line in output_path.read_text(encoding='utf-8').splitlines())
            self.assertEqual(outputs['should_run'], 'true')
            self.assertEqual(outputs['as_of'], DAY)
            self.assertEqual(outputs['reason'], 'AUTOMATIC_CALCULATION_DUE')


if __name__=='__main__':unittest.main()
