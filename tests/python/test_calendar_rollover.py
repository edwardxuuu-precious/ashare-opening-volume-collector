"""Exchange notice dates and consumer behavior on both sides of the 2026 close."""
import _bootstrap
from datetime import datetime
from pathlib import Path
import json
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import actions_runner
from backend.chips import calendar, concentration, concentration_two, concentration_v2, golden, runner, stability
from backend.cycle_bottom import sources
from backend.golden import update
from backend.golden_projection import daily, index_sources, model
from backend.trend_volume import daily as trend
from backend.triangles import daily as triangles
from deploy.actions import dispatcher
from scripts import daily_state
from tooling import chip_followup_guard as guard
from test_actions_runner import base_members, fixture, FakeS3, BUCKET
from test_chip_suspension_evidence import CODE, evidence, model as suspension_model, overlay, sse
from test_golden_projection_indices import payload

LAST = '2026-12-31'
FIRST = '2027-01-04'


def at(day, clock='17:00'):
    return datetime.fromisoformat(day+'T'+clock+'+08:00')


class Rollover(unittest.TestCase):
    def test_every_exchange_closure_weekend_and_resumption(self):
        # SSE 4229 / SZSE 624535 / BSE 52, published 2026-12-23.
        periods = [('01-01', '01-03', '01-04'), ('02-05', '02-13', '02-15'),
                   ('04-03', '04-05', '04-06'), ('05-01', '05-05', '05-06'),
                   ('06-09', '06-09', '06-10'), ('09-15', '09-15', '09-16'),
                   ('10-01', '10-07', '10-08')]
        self.assertEqual(calendar.CLOSED_2027, [(start, end) for start, end, _ in periods])
        for start, _, resume in periods:
            day = '2027-'+resume
            self.assertEqual(calendar.sessions('2027-'+start, day), [day])
        for md in ('01-31', '02-14', '05-08', '09-26', '10-09'):
            day = '2027-'+md
            self.assertEqual(calendar.sessions(day, day), [])
        for start, end in [('2025-12-31', FIRST), (LAST, '2028-01-01'), (FIRST, LAST)]:
            with self.assertRaisesRegex(ValueError, 'OFFICIAL_CALENDAR_YEAR_UNAVAILABLE'):
                calendar.sessions(start, end)

    def test_january_axes_do_not_restart_at_new_year(self):
        previous = calendar.sessions('2026-01-01', LAST)
        january = [f'2027-01-{n:02d}' for n in (4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 18)]
        self.assertEqual(calendar.sessions('2026-01-01', FIRST), previous+[FIRST])
        self.assertEqual(calendar.sessions('2026-12-20', '2027-01-10'), previous[-9:]+january[:5])
        for index, day in enumerate(january, 1):
            axis = previous + january[:index]
            self.assertEqual(calendar.last_ten(day), axis[-10:])
            self.assertEqual(concentration.trailing_sessions(day), axis[-21:])
            self.assertEqual(concentration_v2.supported_sessions(day), axis)
            self.assertEqual(concentration_two.supported_sessions(day), axis)
        for day in ('2027-01-01', '2027-01-02', '2027-01-03'):
            with self.assertRaisesRegex(ValueError, 'TEN_COMPLETED'):
                calendar.last_ten(day)
            with self.assertRaisesRegex(ValueError, 'TWENTY_ONE_COMPLETED'):
                concentration.trailing_sessions(day)

    def test_consumers_follow_the_last_completed_session(self):
        for day, expected in [(LAST, LAST), ('2027-01-01', LAST), ('2027-01-02', LAST),
                              ('2027-01-03', LAST), (FIRST, FIRST), ('2027-01-05', '2027-01-05')]:
            moment = at(day)
            with self.subTest(day=day), patch.object(runner, 'datetime') as clock:
                clock.now.return_value = moment
                self.assertEqual(runner.target_day(), expected)
                self.assertEqual(update.target_session(moment), expected)
                self.assertEqual(trend.latest_completed_session(moment), expected)
                self.assertEqual(triangles.latest_completed_session(moment), expected)
                self.assertEqual(guard.time_gate(moment)['action'], 'READY' if expected == day else 'SKIP')
                # A lagging source must not lower the expected date.
                with patch.object(sources, 'parse_shanghai', return_value=[{'date': LAST}]), \
                     patch.object(sources, 'parse_csi', return_value=([{'date': LAST}], 0)):
                    _, metadata, _, latest = sources.fetch_sources(moment=moment, fetcher=lambda _: b'')
                    self.assertTrue(metadata[0]['calendarVerified'])
                    self.assertEqual(latest, expected)
        self.assertEqual(update.next_run(at(LAST, '21:00')), FIRST+'T15:45:00+08:00')
        self.assertEqual(update.target_session(at(FIRST, '15:29')), LAST)
        self.assertEqual(trend.latest_completed_session(at(FIRST, '15:39')), LAST)
        self.assertEqual(daily.next_effective_session(LAST, at('2027-01-03').isoformat()), FIRST)
        self.assertEqual(daily.next_effective_session(LAST, at(FIRST).isoformat()), '2027-01-05')

    def test_grids_stability_and_index_continuity(self):
        days = calendar.sessions('2026-01-01', FIRST)[-66:]
        rows = [dict(date=d, open='100', high='100', low='100', close='100',
                     volume_shares='1000', amount_cny='100000', turnover_percent='.01') for d in days]
        event = dict(prefilter_status='PASS', price_position_status='PASS', chip_status='READY',
                     recent_limit_up_dates=[FIRST], limit_evidence=[
                         dict(date=d, status='FAIL' if d != FIRST else 'PASS') for d in days[-10:]])
        summary, _ = stability.classify(event, rows, days[-10:], security_id='999999')
        self.assertEqual(summary['baseline_date'], LAST)
        rows[5]['high'] = '150'
        self.assertEqual(golden.grid_row(dict(security_id='999999', name='Fixture', as_of=FIRST,
                                              history=rows))['status'], 'PASS')
        for spec in index_sources.INDEX_SPECS:
            frame = index_sources.frame_from_sdk(payload(spec, FIRST), spec, FIRST, at(FIRST).isoformat())
            self.assertTrue(model._adjacent_previous({'as_of': LAST}, frame['history'], FIRST))
            self.assertEqual([r['date'] for r in frame['history']], days[-60:])

    def test_halt_lookback_includes_december_but_no_holiday_bars(self):
        raw, receipt = suspension_model(('2026-12-30',))
        merged, _ = overlay(raw, receipt, {'code': CODE}, FIRST, [evidence(FIRST, record=sse(LAST))])
        self.assertEqual(json.loads(merged)['confirmed_no_trade_sessions'], [LAST, FIRST])

    def test_cached_or_incomplete_sina_calendar_is_extended_before_dispatch_and_restore(self):
        with TemporaryDirectory() as root:
            fetch = Mock(return_value=[LAST, '2027-01-01'])
            now = at('2027-01-01')
            daily_state.write_json(Path(root)/'calendar.json',
                                   dict(calendarAsOf='2027-01-01', calendarDates=[LAST], tradingDates=[LAST]))
            saved = daily_state.load_calendar(root, now, fetch)
            fetch.assert_not_called()
            self.assertEqual(saved['tradingDates'], [LAST])
            status = dict(calendarDates=saved['calendarDates'], calendarValidThrough=max(saved['calendarDates']))
            self.assertEqual(status['calendarValidThrough'], '2027-12-31')
            self.assertEqual(dispatcher.choose_work(status, 'close', now), (None, 'non_trading_day'))
            self.assertEqual(dispatcher.choose_work(status, 'close', at(FIRST))[0]['target_date'], FIRST)
            refreshed = daily_state.load_calendar(root, at(FIRST, '14:59'), fetch)
            self.assertEqual(refreshed['calendarDates'], saved['calendarDates'])
            self.assertEqual(refreshed['tradingDates'], [LAST])
            self.assertEqual(daily_state.load_calendar(root, at(FIRST, '15:00'), fetch)['tradingDates'], [LAST, FIRST])
            fetch.assert_called_once()
        with TemporaryDirectory() as root, patch.object(actions_runner, 'datetime', wraps=datetime) as clock, \
             patch.object(actions_runner.worker, 'now', return_value=at(FIRST).isoformat()):
            clock.now.return_value = at(FIRST)
            members = base_members()
            members[1][1]['calendarDates'] = [LAST]
            client = FakeS3()
            fixture(client, members)
            report = actions_runner.restore(client, BUCKET, root, minimum_universe=1, phase='close')
            self.assertEqual(report['selectedTargetDate'], FIRST)
