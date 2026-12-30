import base64
import hashlib
import io
import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from deploy.actions.dispatcher import (CATCHUP_FAILURE_LIMIT, SHANGHAI, STATE_KEY, choose_work,
                                       dispatch_chips_once, dispatch_once, installation_token, trim_ledger)
from deploy.actions.scheduler import template

try:
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import padding, rsa
except ImportError:
    rsa = None


def at(clock="15:30", day="2026-09-08"):
    return datetime.fromisoformat(day + "T" + clock + ":00").replace(tzinfo=SHANGHAI)


def status(**values):
    base = {"calendarDates": ["2026-09-04", "2026-09-07", "2026-09-08", "2026-09-09"],
            "calendarValidThrough": "2026-09-09", "targets": {}}
    base.update(values)
    return base


class MemoryS3:
    def __init__(self, value):
        self.data = {"collector/refresh-status.json": value}
        self.writes = []

    def list_objects_v2(self, Bucket, Prefix, MaxKeys):
        return {"Contents": [{"Key": key} for key in sorted(self.data) if key.startswith(Prefix)][:MaxKeys]}

    def get_object(self, Bucket, Key):
        raw = json.dumps(self.data[Key]).encode()
        return {"Body": io.BytesIO(raw), "ETag": '"' + hashlib.sha256(raw).hexdigest() + '"'}

    def put_object(self, **kwargs):
        key = kwargs["Key"]
        if (kwargs.get("IfNoneMatch") == "*" and key in self.data or
            kwargs.get("IfMatch") is not None and
            (key not in self.data or self.get_object("bucket", key)["ETag"] != kwargs["IfMatch"])):
            raise RuntimeError("PreconditionFailed")
        self.writes.append(kwargs)
        self.data[key] = json.loads(kwargs["Body"])
        return {"ETag": self.get_object("bucket", key)["ETag"]}


class FakeGitHub:
    def __init__(self, active=False):
        self.is_active = active
        self.dispatched = []
        self.runs = {}
        self.error = False

    def active(self):
        return self.is_active

    def dispatch(self, work):
        if self.error:
            raise RuntimeError("remote failure")
        self.dispatched.append(work)
        return {"workflow_run_id": 900 + len(self.dispatched)}

    def run(self, run_id):
        return self.runs[run_id]


class DispatcherDecisionTests(unittest.TestCase):
    def test_verified_primary_and_complete_collection_leave_late_slots_to_native_cron(self):
        day = '2026-09-08'
        s3 = MemoryS3(status(targets={day: {'dataComplete': True, 'priceDataComplete': True}}))
        primary = {'state': 'submitted', 'runId': 100, 'auto_slot': 'primary', 'as_of': day}
        s3.data[STATE_KEY] = {'attempts': {'chips:' + day + ':primary': primary}}
        github = FakeGitHub()
        github.runs[100] = {'status': 'completed', 'conclusion': 'success'}
        with patch.object(s3, 'get_object', wraps=s3.get_object) as reads:
            result = dispatch_chips_once({}, s3, 'bucket', lambda: github, at('21:22'))
            overnight = dispatch_chips_once({}, s3, 'bucket', lambda: self.fail('No second GitHub poll'),
                                            at('02:22', '2026-09-09'))
        for decision in (result, overnight):
            self.assertEqual(decision['reason'], 'chip_native_catchup')
            self.assertFalse(decision['dispatched'])
        self.assertEqual([request['Key'] for request in s3.writes], [STATE_KEY])
        self.assertEqual({call.kwargs.get('Key') or call.args[1] for call in reads.call_args_list},
                         {'collector/refresh-status.json', STATE_KEY})

    def test_failed_primary_preserves_watchdog_even_with_complete_collection(self):
        day = '2026-09-08'
        s3 = MemoryS3(status(targets={day: {'dataComplete': True, 'priceDataComplete': True}}))
        primary = {'state': 'submitted', 'runId': 100, 'auto_slot': 'primary', 'as_of': day}
        s3.data[STATE_KEY] = {'attempts': {'chips:' + day + ':primary': primary}}
        github = FakeGitHub()
        github.active = lambda workflow: False
        github.dispatch_chips = lambda work: {'workflow_run_id': 101}
        for observation in ({'status': 'completed', 'conclusion': 'failure'}, RuntimeError('unavailable')):
            s3.data[STATE_KEY] = {'attempts': {'chips:' + day + ':primary': primary}}
            with patch.object(github, 'run', side_effect=[observation]):
                result = dispatch_chips_once({}, s3, 'bucket', lambda: github, at('21:22'))
            self.assertTrue(result['dispatched'])
            self.assertEqual(result['auto_slot'], 'evening')

    def test_price_boundary_matches_collector_contract(self):
        from deploy.actions.dispatcher import PRICE_REQUIRED_FROM
        from backend.scripts.reconciliation import PRICE_REQUIRED_FROM as collector_boundary
        self.assertEqual(PRICE_REQUIRED_FROM, collector_boundary)

    def test_1530_boundary_and_target_inputs(self):
        self.assertEqual(choose_work(status(), "close", at("15:29"))[1], "before_close_refresh")
        work, reason = choose_work(status(), "close", at())
        self.assertEqual(reason, "due")
        self.assertEqual(work, {"phase": "close", "target_date": "2026-09-08", "max_minutes": "285"})

    def test_holiday_uses_calendar_not_weekdays(self):
        saved = status(calendarDates=["2026-09-07", "2026-09-09"])
        self.assertEqual(choose_work(saved, "close", at())[1], "non_trading_day")

    def test_missing_and_stale_calendars_fail_closed(self):
        self.assertEqual(choose_work({}, "close", at())[1], "calendar_unavailable")
        self.assertEqual(choose_work(status(calendarValidThrough="2026-09-07"), "close", at())[1], "calendar_expired")

    def test_cutoff_and_priority_yield(self):
        saved = status(targets={"2026-09-07": {"unprocessedCount": 2713}})
        for clock in ("06:59", "23:55", "23:59"):
            self.assertEqual(choose_work(saved, "watchdog", at(clock))[1], "outside_collection_window")
        for clock in ("09:40", "09:49", "15:20", "15:29"):
            self.assertEqual(choose_work(saved, "watchdog", at(clock))[1], "priority_yield_window")
        work, _ = choose_work(saved, "catchup", at("07:00"))
        self.assertEqual(work["target_date"], "2026-09-07")
        self.assertEqual(work["max_minutes"], "160")

    def test_opening_prefetch_has_priority_and_does_not_dispatch_close(self):
        saved = status(targets={"2026-09-07": {"unprocessedCount": 10}})
        self.assertEqual(choose_work(saved, "watchdog", at("09:50"))[0]["phase"], "opening")
        saved["targets"]["2026-09-08"] = {"openingComplete": True}
        self.assertEqual(choose_work(saved, "opening", at("10:00"))[1], "opening_complete")
        self.assertEqual(choose_work(saved, "watchdog", at("11:30"))[0]["phase"], "catchup")

    def test_unknown_history_not_repeated_by_watchdog(self):
        self.assertEqual(choose_work(status(), "watchdog", at("07:00"))[1], "no_known_backlog")
        self.assertEqual(choose_work(status(), "catchup", at("07:00"))[0]["target_date"], "2026-09-07")

    def test_automatic_backlog_excludes_dates_before_six_month_window(self):
        saved = status(calendarDates=["2026-03-06", "2026-09-24", "2026-09-28"],
                       calendarValidThrough="2026-09-28", targets={
                           "2026-03-06": {"dataComplete": False},
                           "2026-09-24": {"dataComplete": True, "priceDataComplete": True},
                       })
        for phase in ("catchup", "watchdog"):
            with self.subTest(phase=phase):
                self.assertEqual(choose_work(saved, phase, at("07:00", "2026-09-27")),
                                 (None, "no_known_backlog"))

    def test_bootstrap_does_not_select_unknown_dates_outside_six_month_window(self):
        saved = status(calendarDates=["2026-03-06", "2026-09-28"],
                       calendarValidThrough="2026-09-28")
        self.assertEqual(choose_work(saved, "catchup", at("07:00", "2026-09-27")),
                         (None, "no_known_backlog"))

    def test_catchup_bootstrap_not_starved_by_deferred_or_tripped_older_history(self):
        day, missing_prev, old = "2026-09-08", "2026-09-07", "2026-09-04"
        deferred = status(targets={old: {"dataComplete": False, "nextRetryAt": "2026-09-08T10:00:00+08:00"}})
        work, reason = choose_work(deferred, "catchup", at("07:00", day))
        self.assertEqual(reason, "due")
        self.assertEqual((work["phase"], work["target_date"]), ("catchup", missing_prev))
        self.assertEqual(choose_work(deferred, "watchdog", at("07:00", day)), (None, "source_retry_not_due"))

        tripped = status(targets={old: {"dataComplete": False, "pendingCount": 2}})
        attempts = {"catchup:" + old: {"failures": CATCHUP_FAILURE_LIMIT, "backlog": {"pendingCount": 2}}}
        work, reason = choose_work(tripped, "catchup", at("07:00", day), attempts)
        self.assertEqual(reason, "due")
        self.assertEqual((work["phase"], work["target_date"]), ("catchup", missing_prev))
        self.assertEqual(choose_work(tripped, "watchdog", at("07:00", day), attempts),
                         (None, "catchup_failure_limit"))

        due_old = status(targets={old: {"dataComplete": False, "pendingCount": 2,
                                        "lastAttemptedAt": "2026-09-07T08:00:00+08:00"}})
        work, reason = choose_work(due_old, "catchup", at("07:00", day))
        self.assertEqual(reason, "due")
        self.assertEqual(work["target_date"], missing_prev)

        attempts["catchup:" + missing_prev] = {"failures": CATCHUP_FAILURE_LIMIT}
        self.assertEqual(choose_work(tripped, "catchup", at("07:00", day), attempts),
                         (None, "catchup_failure_limit"))

    def test_automatic_window_matches_runner_at_month_ends_and_shanghai_date(self):
        from backend.scripts.retention import six_month_start
        for today in ("2026-09-27", "2026-08-31", "2024-08-31", "2026-03-31", "2026-01-31"):
            start = six_month_start(today)
            before = (datetime.fromisoformat(start) - timedelta(days=1)).date().isoformat()
            # UTC is still the previous date at Shanghai's 07:00 trigger.
            now = datetime.fromisoformat(today + "T07:00:00+08:00").astimezone(timezone.utc)
            for phase in ("catchup", "watchdog"):
                for candidate in (before, start):
                    with self.subTest(today=today, phase=phase, candidate=candidate):
                        saved = status(calendarDates=[candidate, today], calendarValidThrough=today,
                                       targets={candidate: {"dataComplete": False}})
                        work, reason = choose_work(saved, phase, now)
                        if candidate == start:
                            self.assertEqual(reason, "due")
                            self.assertEqual(work["target_date"], start)
                        else:
                            self.assertEqual((work, reason), (None, "no_known_backlog"))

    def test_next_source_retry_blocks_even_with_unprocessed_rows(self):
        target = {"retryableCount": 5, "unprocessedCount": 0, "nextRetryAt": "2026-09-08T08:00:00Z"}
        saved = status(targets={"2026-09-08": target})
        self.assertEqual(choose_work(saved, "watchdog", at())[1], "source_retry_not_due")
        target["unprocessedCount"] = 1
        self.assertEqual(choose_work(saved, "watchdog", at())[1], "source_retry_not_due")

    def test_watchdog_uses_due_history_while_current_day_retry_is_deferred(self):
        saved = status(targets={
            "2026-09-08": {"openingComplete": False, "nextRetryAt": "2026-09-08T03:00:00Z"},
            "2026-09-07": {"dataComplete": False, "unprocessedCount": 4},
        })
        work, reason = choose_work(saved, "watchdog", at("10:00"))
        self.assertEqual(reason, "due")
        self.assertEqual(work["phase"], "catchup")
        self.assertEqual(work["target_date"], "2026-09-07")
        self.assertEqual(choose_work(saved, "opening", at("10:00"))[1], "source_retry_not_due")

    def test_deferred_newer_history_does_not_hide_due_older_history(self):
        saved = status(targets={
            "2026-09-08": {"dataComplete": True},
            "2026-09-07": {"dataComplete": False, "nextRetryAt": "2026-09-08T10:00:00Z"},
            "2026-09-04": {"dataComplete": False, "nextRetryAt": "2026-09-08T07:00:00Z"},
        })
        for phase in ("watchdog", "catchup"):
            with self.subTest(phase=phase):
                work, reason = choose_work(saved, phase, at())
                self.assertEqual(reason, "due")
                self.assertEqual(work["target_date"], "2026-09-04")
        saved["targets"]["2026-09-08"] = {"dataComplete": False,
            "nextRetryAt": "2026-09-08T10:00:00Z"}
        self.assertEqual(choose_work(saved, "close", at())[1], "source_retry_not_due")

    def test_all_history_deferred_reports_source_retry(self):
        saved = status(targets={
            "2026-09-08": {"dataComplete": True},
            "2026-09-07": {"dataComplete": False, "nextRetryAt": "2026-09-08T10:00:00Z"},
        })
        for phase in ("watchdog", "catchup"):
            with self.subTest(phase=phase):
                self.assertEqual(choose_work(saved, phase, at())[1], "source_retry_not_due")

    def test_due_latest_retry_does_not_starve_unattempted_history(self):
        saved = status(targets={
            "2026-09-08": {"dataComplete": False, "firstPassComplete": True,
                           "lastAttemptedAt": "2026-09-08T07:00:00Z"},
            "2026-09-07": {"dataComplete": False, "unprocessedCount": 0,
                           "lastAttemptedAt": "2026-09-08T06:00:00Z"},
            "2026-09-04": {"dataComplete": False, "unprocessedCount": 2000},
        })
        work, reason = choose_work(saved, "watchdog", at())
        self.assertEqual(reason, "due")
        self.assertEqual(work["target_date"], "2026-09-04")
        self.assertEqual(choose_work(saved, "close", at())[0]["target_date"], "2026-09-08")
        saved["targets"]["2026-09-04"]["lastAttemptedAt"] = "2026-09-08T07:10:00Z"
        self.assertEqual(choose_work(saved, "watchdog", at())[0]["target_date"], "2026-09-07")

    def test_first_pass_keeps_current_day_priority(self):
        saved = status(targets={
            "2026-09-08": {"dataComplete": False, "firstPassComplete": False,
                           "unprocessedCount": 1, "lastAttemptedAt": "2026-09-08T07:00:00Z"},
            "2026-09-07": {"dataComplete": False},
        })
        self.assertEqual(choose_work(saved, "watchdog", at())[0]["target_date"], "2026-09-08")

    def test_catchup_rotates_due_history_oldest_attempt_first(self):
        saved = status(targets={
            "2026-09-07": {"dataComplete": False, "unprocessedCount": 0,
                           "lastAttemptedAt": "2026-09-08T06:00:00Z"},
            "2026-09-04": {"dataComplete": False},
        })
        work, reason = choose_work(saved, "catchup", at("07:00"))
        self.assertEqual(reason, "due")
        self.assertEqual(work["target_date"], "2026-09-04")
        saved["targets"]["2026-09-04"]["lastAttemptedAt"] = "2026-09-08T06:00:00Z"
        self.assertEqual(choose_work(saved, "catchup", at("07:00"))[0]["target_date"], "2026-09-07")

    def test_green_first_pass_does_not_mean_complete(self):
        saved = status(targets={"2026-09-08": {"firstPassCompletedAt": "2026-09-08T08:00:00Z",
                       "unprocessedCount": 0, "retryableCount": 6, "dataComplete": False}})
        self.assertEqual(choose_work(saved, "watchdog", at("17:00"))[1], "due")
        saved["targets"]["2026-09-08"]["dataComplete"] = True
        self.assertEqual(choose_work(saved, "close", at("17:00"))[1], "data_complete")

    def test_current_day_requires_prices_from_contract_start(self):
        day = "2026-09-21"
        for price_complete in (False, None):
            with self.subTest(price_complete=price_complete):
                target = {"dataComplete": True, "priceDataComplete": price_complete}
                saved = status(calendarDates=[day], calendarValidThrough=day,
                               targets={day: target})
                work, reason = choose_work(saved, "close", at(day=day))
                self.assertEqual(reason, "due")
                self.assertEqual(work["target_date"], day)

    def test_price_only_history_is_resumed_but_legacy_prices_are_not(self):
        today, day, legacy = "2026-09-22", "2026-09-21", "2026-09-18"
        targets = {
            today: {"dataComplete": True, "priceDataComplete": True},
            day: {"dataComplete": True, "priceDataComplete": False},
            legacy: {"dataComplete": True, "priceDataComplete": False},
        }
        saved = status(calendarDates=[legacy, day, today], calendarValidThrough=today,
                       targets=targets)
        work, reason = choose_work(saved, "watchdog", at(day=today))
        self.assertEqual(reason, "due")
        self.assertEqual(work["target_date"], day)
        targets[day]["priceDataComplete"] = True
        self.assertEqual(choose_work(saved, "watchdog", at(day=today))[1], "no_known_backlog")

    def test_disabled_writer_is_never_dispatched(self):
        self.assertEqual(choose_work(status(writerDisabled=True), "close", at())[1], "writer_disabled")


class DispatcherExecutionTests(unittest.TestCase):
    def test_status_timeout_with_no_response_is_preserved_and_does_not_dispatch(self):
        from botocore.exceptions import ReadTimeoutError
        s3 = MemoryS3(status())
        with patch.object(s3, 'get_object', side_effect=ReadTimeoutError(endpoint_url='offline')), \
                self.assertRaises(ReadTimeoutError):
            dispatch_once({}, s3, 'bucket', self.fail, at('07:00'))
        self.assertFalse(s3.writes)

    def test_legacy_catchup_storm_stops_before_token_or_write(self):
        s3 = MemoryS3(status(targets={"2026-09-07": {"pendingCount": 1}}))
        s3.data[STATE_KEY] = {"attempts": {"catchup:2026-09-07": {"failures": 561, "runId": 22}}}
        for phase in ("catchup", "watchdog"):
            result = dispatch_once({"phase": phase}, s3, "bucket", self.fail, at("07:00"))
            self.assertEqual(result, {"dispatched": False, "reason": "catchup_failure_limit"})
        self.assertFalse(s3.writes)

    def test_december_legacy_ledger_survives_trim_without_backlog_and_never_dispatches(self):
        now = at("07:00", "2026-12-28")
        day = "2026-12-07"
        s3 = MemoryS3(status(calendarDates=[day, "2026-12-28"], calendarValidThrough="2026-12-31",
                             targetDate=day, pendingCount=1))
        ledger = {"attempts": {"catchup:" + day: {"failures": 561, "lastDispatchAt": day+"T09:00:00Z"}}}
        trim_ledger(ledger, now)
        s3.data[STATE_KEY] = ledger
        for phase in ("watchdog", "catchup"):
            self.assertEqual(dispatch_once({"phase": phase}, s3, "bucket", self.fail, now),
                             {"dispatched": False, "reason": "catchup_failure_limit"})
        self.assertFalse(s3.writes)

    def test_collection_status_fallback_preserves_progress_and_defers_healthy_late_slot(self):
        github = FakeGitHub()
        s3 = MemoryS3({})
        fallback = "data/collection-status.json"
        s3.data[fallback] = status(targetDate="2026-09-07", pendingCount=1)
        key = "catchup:2026-09-07"
        s3.data[STATE_KEY] = {"attempts": {key: {"failures": 5, "backlog": {"pendingCount": 2}}}}
        self.assertTrue(dispatch_once({}, s3, "bucket", lambda: github, at("07:00"))["dispatched"])
        record = s3.data[STATE_KEY]["attempts"][key]
        self.assertEqual((record["failures"], record["backlog"]), (0, {"pendingCount": 1}))
        day = "2026-09-08"
        s3.data[fallback] = status(latestDate=day, dataComplete=True, priceDataComplete=True)
        primary = dict(state="submitted", as_of=day, auto_slot="primary", runId=1, successfulRunId=1)
        s3.data[STATE_KEY]["attempts"]["chips:"+day+":primary"] = primary
        self.assertEqual(dispatch_chips_once({}, s3, "bucket", self.fail, at("21:22"))["reason"],
                         "chip_native_catchup")

    def test_nth_stalled_failure_stops_even_after_backoff_until_real_progress(self):
        now, github = at("08:00"), FakeGitHub()
        key = "catchup:2026-09-07"
        s3 = MemoryS3(status(targets={"2026-09-07": {"pendingCount": 2, "lastAttemptedAt": now.isoformat()}}))
        s3.data[STATE_KEY] = {"attempts": {key: {"runId": 22, "failures": CATCHUP_FAILURE_LIMIT - 1,
                                                "backlog": {"pendingCount": 2}}}}
        github.runs[22] = {"status": "completed", "conclusion": "failure",
                           "updated_at": (now - timedelta(hours=1)).isoformat()}
        result = dispatch_once({}, s3, "bucket", lambda: github, now)
        self.assertEqual(result["reason"], "catchup_failure_limit")
        self.assertEqual(s3.data[STATE_KEY]["attempts"][key]["failures"], CATCHUP_FAILURE_LIMIT)
        self.assertFalse(github.dispatched)
        s3.data["collector/refresh-status.json"]["targets"]["2026-09-07"]["pendingCount"] = 1
        self.assertTrue(dispatch_once({}, s3, "bucket", lambda: github, now)["dispatched"])
        record = s3.data[STATE_KEY]["attempts"][key]
        self.assertEqual(record["failures"], 0)
        self.assertEqual(record["backlog"], {"pendingCount": 1})

    def test_breaker_rotates_to_other_history_and_preserves_today_priority(self):
        saved = status(targets={"2026-09-07": {"pendingCount": 1}, "2026-09-04": {"pendingCount": 2}})
        attempts = {"catchup:" + day: {"failures": 561} for day in ("2026-09-07", "2026-09-08")}
        for clock, phase, day in (("07:00", "catchup", "2026-09-04"),
                                  ("10:00", "opening", "2026-09-08"), ("15:30", "close", "2026-09-08")):
            work, _ = choose_work(saved, "watchdog", at(clock), attempts)
            self.assertEqual((work["phase"], work["target_date"]), (phase, day))

    def test_tripped_target_survives_ledger_trim_only_within_automatic_window(self):
        ledger = {"attempts": {key: {"failures": 561, "lastDispatchAt": "2026-03-09T00:00:00Z"}
                               for key in ("catchup:2026-03-09", "catchup:2026-03-06", "close:2026-03-09")}}
        trim_ledger(ledger, at())
        self.assertEqual(list(ledger["attempts"]), ["catchup:2026-03-09"])

    def test_same_day_catchup_and_opening_expire_from_ledger_after_14_days(self):
        ledger = {"attempts": {
            key: {"failures": CATCHUP_FAILURE_LIMIT, "lastDispatchAt": "2026-03-09T00:00:00Z"}
            for key in ("catchup:2026-03-09", "catchup:2026-03-09:same-day", "opening:2026-03-09")
        }}
        trim_ledger(ledger, at())
        self.assertEqual(list(ledger["attempts"]), ["catchup:2026-03-09"])

    def test_same_day_catchup_breaker_isolated_from_t_plus_1_until_post_day_limit(self):
        day, next_day = "2026-09-08", "2026-09-09"
        s3 = MemoryS3(status(targets={
            day: {"dataComplete": False, "firstPassComplete": True,
                  "unprocessedCount": 0, "pendingCount": 1, "priceMissing": 0},
            next_day: {"openingComplete": True, "dataComplete": True, "priceDataComplete": True},
        }))
        github = FakeGitHub()
        t = at("16:00", day)
        for index in range(CATCHUP_FAILURE_LIMIT):
            res = dispatch_once({}, s3, "bucket", lambda: github, t)
            self.assertTrue(res["dispatched"], index)
            self.assertEqual((res["phase"], res["targetDate"]), ("catchup", day))
            github.runs[res["runId"]] = {"status": "completed", "conclusion": "failure",
                                         "updated_at": (t + timedelta(minutes=2)).isoformat()}
            t += timedelta(minutes=40)
        stopped = dispatch_once({}, s3, "bucket", lambda: github, t)
        self.assertEqual(stopped, {"dispatched": False, "reason": "catchup_failure_limit"})
        writes_before = len(s3.writes)
        self.assertEqual(dispatch_once({}, s3, "bucket", self.fail, t + timedelta(minutes=40)),
                         {"dispatched": False, "reason": "catchup_failure_limit"})
        self.assertEqual(len(s3.writes), writes_before)

        t1_times = [at(clock, next_day) for clock in ("07:00", "07:40", "08:20", "09:00", "10:00", "10:40")]
        for index, stamp in enumerate(t1_times[:-1]):
            res = dispatch_once({}, s3, "bucket", lambda: github, stamp)
            self.assertTrue(res["dispatched"], (index, res))
            self.assertEqual((res["phase"], res["targetDate"]), ("catchup", day))
            github.runs[res["runId"]] = {"status": "completed", "conclusion": "failure",
                                         "updated_at": (stamp + timedelta(minutes=2)).isoformat()}
        self.assertEqual(dispatch_once({}, s3, "bucket", lambda: github, t1_times[-1]),
                         {"dispatched": False, "reason": "catchup_failure_limit"})
        writes_before = len(s3.writes)
        self.assertEqual(dispatch_once({}, s3, "bucket", self.fail, at("11:20", next_day)),
                         {"dispatched": False, "reason": "catchup_failure_limit"})
        self.assertEqual(len(s3.writes), writes_before)
        attempts = s3.data[STATE_KEY]["attempts"]
        self.assertEqual(attempts["catchup:" + day + ":same-day"]["failures"], CATCHUP_FAILURE_LIMIT)
        self.assertEqual(attempts["catchup:" + day]["failures"], CATCHUP_FAILURE_LIMIT)
        trim_ledger(s3.data[STATE_KEY], at("07:00", "2026-10-01"))
        self.assertIn("catchup:" + day, s3.data[STATE_KEY]["attempts"])
        self.assertNotIn("catchup:" + day + ":same-day", s3.data[STATE_KEY]["attempts"])

    def test_stalled_opening_stops_without_token_or_write_until_durable_progress(self):
        day = "2026-09-08"
        s3 = MemoryS3(status(targets={
            day: {"openingComplete": False, "openingUnprocessedCount": 0, "openingMissingCount": 2},
        }))
        github = FakeGitHub()
        stamps = [at(clock, day) for clock in ("10:00", "10:40", "11:20", "12:00")]
        for index, stamp in enumerate(stamps[:-1]):
            res = dispatch_once({}, s3, "bucket", lambda: github, stamp)
            self.assertTrue(res["dispatched"], index)
            self.assertEqual((res["phase"], res["targetDate"]), ("opening", day))
            github.runs[res["runId"]] = {"status": "completed", "conclusion": "failure",
                                         "updated_at": (stamp + timedelta(minutes=2)).isoformat()}
        stopped = dispatch_once({}, s3, "bucket", lambda: github, stamps[-1])
        self.assertEqual(stopped, {"dispatched": False, "reason": "opening_failure_limit"})
        self.assertEqual(len(github.dispatched), 3)
        writes_before = len(s3.writes)
        for phase in ("opening", "watchdog"):
            self.assertEqual(dispatch_once({"phase": phase}, s3, "bucket", self.fail, at("12:40", day)),
                             {"dispatched": False, "reason": "opening_failure_limit"})
        self.assertEqual(len(s3.writes), writes_before)
        s3.data["collector/refresh-status.json"]["targets"][day]["openingMissingCount"] = 1
        reopened = dispatch_once({"phase": "watchdog"}, s3, "bucket", lambda: github, at("12:40", day))
        self.assertTrue(reopened["dispatched"])
        self.assertEqual((reopened["phase"], reopened["targetDate"]), ("opening", day))
        record = s3.data[STATE_KEY]["attempts"]["opening:" + day]
        self.assertEqual(record["failures"], 0)
        self.assertEqual(record["backlog"], {"openingUnprocessedCount": 0, "openingMissingCount": 1})

    def test_tripped_opening_lets_watchdog_fall_through_to_due_catchup(self):
        day, prev = "2026-09-08", "2026-09-07"
        opening_target = {"openingComplete": False, "openingUnprocessedCount": 2, "openingMissingCount": 2}
        saved = status(targets={
            day: opening_target,
            prev: {"dataComplete": False, "pendingCount": 2},
        })
        attempts = {"opening:" + day: {"failures": 3, "backlog": {"openingUnprocessedCount": 2, "openingMissingCount": 2}}}
        self.assertEqual(choose_work(saved, "opening", at("10:00", day), attempts),
                         (None, "opening_failure_limit"))
        work, reason = choose_work(saved, "watchdog", at("10:00", day), attempts)
        self.assertEqual(reason, "due")
        self.assertEqual((work["phase"], work["target_date"]), ("catchup", prev))

        s3, github = MemoryS3(saved), FakeGitHub()
        s3.data[STATE_KEY] = {"attempts": dict(attempts)}
        self.assertEqual(dispatch_once({"phase": "opening"}, s3, "bucket", self.fail, at("10:00", day)),
                         {"dispatched": False, "reason": "opening_failure_limit"})
        self.assertFalse(s3.writes)
        dispatched = dispatch_once({"phase": "watchdog"}, s3, "bucket", lambda: github, at("10:00", day))
        self.assertTrue(dispatched["dispatched"])
        self.assertEqual((dispatched["phase"], dispatched["targetDate"]), ("catchup", prev))

        saved["targets"][prev] = {"dataComplete": False, "pendingCount": 1, "sourceBlockedCount": 1,
                                  "unprocessedCount": 0, "retryableCount": 0, "automaticActionableCount": 0}
        self.assertEqual(choose_work(saved, "watchdog", at("10:00", day), attempts),
                         (None, "opening_failure_limit"))
        opening_target["openingUnprocessedCount"] = 1
        work, reason = choose_work(saved, "watchdog", at("10:00", day), attempts)
        self.assertEqual(reason, "due")
        self.assertEqual((work["phase"], work["target_date"]), ("opening", day))

    def test_stalled_close_stops_without_token_or_write_until_durable_progress(self):
        day = "2026-09-08"
        s3 = MemoryS3(status(targets={
            day: {"dataComplete": False, "firstPassComplete": False,
                  "unprocessedCount": 2, "pendingCount": 2, "priceMissing": 1},
        }))
        github = FakeGitHub()
        stamps = [at(clock, day) for clock in ("15:30", "16:10", "16:50", "17:30", "18:10", "18:50")]
        for index, stamp in enumerate(stamps[:-1]):
            res = dispatch_once({}, s3, "bucket", lambda: github, stamp)
            self.assertTrue(res["dispatched"], index)
            self.assertEqual((res["phase"], res["targetDate"]), ("close", day))
            github.runs[res["runId"]] = {"status": "completed", "conclusion": "failure",
                                         "updated_at": (stamp + timedelta(minutes=2)).isoformat()}
        stopped = dispatch_once({}, s3, "bucket", lambda: github, stamps[-1])
        self.assertEqual(stopped, {"dispatched": False, "reason": "close_failure_limit"})
        self.assertEqual(len(github.dispatched), 5)
        writes_before = len(s3.writes)
        for phase in ("close", "watchdog"):
            self.assertEqual(dispatch_once({"phase": phase}, s3, "bucket", self.fail, at("19:30", day)),
                             {"dispatched": False, "reason": "close_failure_limit"})
        self.assertEqual(len(s3.writes), writes_before)
        s3.data["collector/refresh-status.json"]["targets"][day].update(unprocessedCount=1, pendingCount=1)
        reopened = dispatch_once({"phase": "watchdog"}, s3, "bucket", lambda: github, at("19:30", day))
        self.assertTrue(reopened["dispatched"])
        self.assertEqual((reopened["phase"], reopened["targetDate"]), ("close", day))
        record = s3.data[STATE_KEY]["attempts"]["close:" + day]
        self.assertEqual(record["failures"], 0)
        self.assertEqual(record["backlog"], {"unprocessedCount": 1, "pendingCount": 1, "priceMissing": 1})

    def test_tripped_close_lets_watchdog_fall_through_to_due_history_not_today_catchup(self):
        day, prev = "2026-09-08", "2026-09-07"
        close_target = {"dataComplete": False, "firstPassComplete": False,
                        "unprocessedCount": 2, "pendingCount": 2, "priceMissing": 0}
        saved = status(targets={
            day: close_target,
            prev: {"dataComplete": False, "pendingCount": 2},
        })
        attempts = {"close:" + day: {"failures": 5, "backlog": {"unprocessedCount": 2, "pendingCount": 2, "priceMissing": 0}}}
        self.assertEqual(choose_work(saved, "close", at("16:00", day), attempts),
                         (None, "close_failure_limit"))
        for phase in ("watchdog", "catchup"):
            work, reason = choose_work(saved, phase, at("16:00", day), attempts)
            self.assertEqual(reason, "due", phase)
            self.assertEqual((work["phase"], work["target_date"]), ("catchup", prev), phase)

        s3, github = MemoryS3(saved), FakeGitHub()
        s3.data[STATE_KEY] = {"attempts": dict(attempts)}
        self.assertEqual(dispatch_once({"phase": "close"}, s3, "bucket", self.fail, at("16:00", day)),
                         {"dispatched": False, "reason": "close_failure_limit"})
        self.assertFalse(s3.writes)
        dispatched = dispatch_once({"phase": "watchdog"}, s3, "bucket", lambda: github, at("16:00", day))
        self.assertTrue(dispatched["dispatched"])
        self.assertEqual((dispatched["phase"], dispatched["targetDate"]), ("catchup", prev))

        saved["targets"][prev] = {"dataComplete": False, "pendingCount": 1, "sourceBlockedCount": 1,
                                  "unprocessedCount": 0, "retryableCount": 0, "automaticActionableCount": 0}
        for phase in ("watchdog", "catchup"):
            self.assertEqual(choose_work(saved, phase, at("16:00", day), attempts),
                             (None, "close_failure_limit"), phase)
            s3_blocked = MemoryS3(saved)
            s3_blocked.data[STATE_KEY] = {"attempts": dict(attempts)}
            self.assertEqual(dispatch_once({"phase": phase}, s3_blocked, "bucket", self.fail, at("16:00", day)),
                             {"dispatched": False, "reason": "close_failure_limit"}, phase)
            self.assertFalse(s3_blocked.writes)
        close_target["unprocessedCount"] = 1
        work, reason = choose_work(saved, "watchdog", at("16:00", day), attempts)
        self.assertEqual(reason, "due")
        self.assertEqual((work["phase"], work["target_date"]), ("close", day))

    def test_expired_backlog_does_not_mint_token_write_ledger_or_dispatch(self):
        s3 = MemoryS3(status(calendarDates=["2026-03-06", "2026-09-24", "2026-09-28"],
                             calendarValidThrough="2026-09-28", targets={
                                 "2026-03-06": {"dataComplete": False},
                                 "2026-09-24": {"dataComplete": True, "priceDataComplete": True},
                             }))
        def forbidden():
            self.fail("Automatic expired backlog must not request a GitHub token")
        result = dispatch_once({"phase": "catchup"}, s3, "bucket", forbidden,
                               at("07:00", "2026-09-27"))
        self.assertEqual(result, {"dispatched": False, "reason": "no_known_backlog"})
        self.assertFalse(s3.writes)

    def test_duplicate_event_only_posts_once_and_writes_own_state(self):
        s3, github = MemoryS3(status()), FakeGitHub()
        first = dispatch_once({"phase": "close"}, s3, "bucket", lambda: github, at())
        second = dispatch_once({"phase": "close"}, s3, "bucket", lambda: github, at() + timedelta(seconds=30))
        self.assertTrue(first["dispatched"])
        self.assertEqual(second["reason"], "dispatch_backoff")
        self.assertEqual(len(github.dispatched), 1)
        self.assertTrue(all(write["Key"] == STATE_KEY and write["ServerSideEncryption"] == "AES256" for write in s3.writes))

    def test_github_active_or_private_lease_prevents_dispatch(self):
        s3, github = MemoryS3(status()), FakeGitHub(active=True)
        self.assertEqual(dispatch_once({}, s3, "bucket", lambda: github, at())["reason"], "github_run_active")
        s3.data["collector/actions-lease.json"] = {"expiresAt": at().timestamp() + 3600}
        def forbidden():
            self.fail("Do not mint a token when a production lease is active")
        self.assertEqual(dispatch_once({}, s3, "bucket", forbidden, at())["reason"], "production_writer_active")
        self.assertFalse(github.dispatched)

    def test_workflow_failure_has_5_15_30_minute_backoff(self):
        s3, github = MemoryS3(status()), FakeGitHub()
        now = at()
        for failures, delay in ((0, 5), (1, 15), (2, 30), (3, 30)):
            s3.data[STATE_KEY] = {"attempts": {"close:2026-09-08": {"runId": 22, "failures": failures}}}
            github.runs[22] = {"status": "completed", "conclusion": "failure", "updated_at": now.isoformat()}
            result = dispatch_once({}, s3, "bucket", lambda: github, now)
            self.assertEqual(result["reason"], "failed_run_backoff")
            expected = (now + timedelta(minutes=delay)).astimezone(SHANGHAI)
            self.assertEqual(datetime.fromisoformat(result["nextAttemptAt"].replace("Z", "+00:00")), expected)
        self.assertFalse(github.dispatched)

    def test_uncertain_dispatch_is_saved_before_error_without_secret_output(self):
        s3, github = MemoryS3(status()), FakeGitHub()
        github.error = True
        with self.assertRaisesRegex(RuntimeError, "private retry ledger saved"):
            dispatch_once({}, s3, "bucket", lambda: github, at())
        record = s3.data[STATE_KEY]["attempts"]["close:2026-09-08"]
        self.assertEqual(record["failures"], 1)
        self.assertIn("nextAttemptAt", record)

    def test_completed_run_success_still_resumes_actual_missing_rows(self):
        s3, github = MemoryS3(status()), FakeGitHub()
        s3.data[STATE_KEY] = {"attempts": {"close:2026-09-08": {"runId": 22, "failures": 2}}}
        github.runs[22] = {"status": "completed", "conclusion": "success"}
        result = dispatch_once({}, s3, "bucket", lambda: github, at())
        self.assertTrue(result["dispatched"])
        self.assertEqual(s3.data[STATE_KEY]["attempts"]["close:2026-09-08"]["failures"], 0)


class SchedulerTemplateTests(unittest.TestCase):
    def build(self, **kwargs):
        return template("example-stock-bucket", "collector/dispatcher-code/release.zip",
                        "/stock/scheduler/github-app-key", 123, 456, 789, **kwargs)

    def test_precise_shanghai_schedules_disabled_until_explicit_enable(self):
        resources = self.build()["Resources"]
        expected = {"OpeningSchedule": "cron(50 9 * * ? *)", "CloseSchedule": "cron(30 15 * * ? *)",
                    "CatchupSchedule": "cron(0 7 * * ? *)", "WatchdogSchedule": "cron(2/5 2,7-23 * * ? *)"}
        for key, expression in expected.items():
            props = resources[key]["Properties"]
            self.assertEqual(props["ScheduleExpression"], expression)
            self.assertEqual(props["ScheduleExpressionTimezone"], "Asia/Shanghai")
            self.assertEqual(props["FlexibleTimeWindow"], {"Mode": "OFF"})
            self.assertEqual(props["State"], "DISABLED")
        self.assertEqual(self.build(enabled=True)["Resources"]["CloseSchedule"]["Properties"]["State"], "ENABLED")

    def test_no_data_write_or_lease_ownership_or_expensive_compute(self):
        value = self.build()
        statements = value["Resources"]["DispatcherRole"]["Properties"]["Policies"][0]["PolicyDocument"]["Statement"]
        writes = [s for s in statements if "s3:PutObject" in s["Action"]]
        self.assertEqual([s["Resource"] for s in writes], ["arn:aws:s3:::example-stock-bucket/collector/dispatcher-state.json"])
        self.assertNotIn("s3:DeleteObject", str(statements))
        self.assertNotIn("AWS::EC2", str(value))
        self.assertNotIn("AWS::DynamoDB", str(value))
        self.assertNotIn("AWS::KMS::Key", str(value))
        self.assertNotIn("ReservedConcurrentExecutions", value["Resources"]["Dispatcher"]["Properties"])

    def test_parameter_and_artifact_scope(self):
        for name in ("/other/app-key", "/stock/scheduler/../secret", "*"):
            with self.assertRaises(ValueError):
                template("example-stock-bucket", "collector/dispatcher-code/release.zip", name, 1, 2, 3)
        for code in ("data/release.zip", "collector/dispatcher-code/../private.zip"):
            with self.assertRaises(ValueError):
                template("example-stock-bucket", code, "/stock/scheduler/key", 1, 2, 3)


@unittest.skipIf(rsa is None, "Lambda cryptography dependency is not installed in the project environment")
class AppTokenTests(unittest.TestCase):
    def setUp(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        pem = self.key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                     serialization.NoEncryption()).decode()
        self.parameter_requests = []
        requests = self.parameter_requests
        class SSM:
            def get_parameter(self, **kwargs):
                requests.append(kwargs)
                return {"Parameter": {"Value": pem}}
        self.ssm = SSM()
        self.env = {"GITHUB_PRIVATE_KEY_PARAMETER": "/stock/scheduler/key", "GITHUB_APP_ID": "123",
                    "GITHUB_INSTALLATION_ID": "456", "GITHUB_REPOSITORY_ID": "789"}

    def token(self, permissions=None, private=False):
        requests = []
        def request(api, method, path, payload=None):
            requests.append((api.token, method, path, payload))
            if path.startswith("/app/installations/"):
                return {"token": "non-secret-test-fixture", "permissions": permissions or {"actions": "write", "metadata": "read"}}
            return {"id": 789, "full_name": "edwardxuuu-precious/ashare-opening-volume-collector", "private": private}
        with patch("deploy.actions.dispatcher.GitHub.request", request):
            result = installation_token(self.ssm, self.env, at())
        return result, requests

    def test_jwt_signature_and_exact_repo_permission_narrowing(self):
        result, requests = self.token()
        self.assertEqual(result, "non-secret-test-fixture")
        token, method, path, payload = requests[0]
        self.assertEqual((method, path), ("POST", "/app/installations/456/access_tokens"))
        self.assertEqual(payload, {"repository_ids": [789], "permissions": {"actions": "write"}})
        header, body, signature = token.split(".")
        decode = lambda value: base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
        self.key.public_key().verify(decode(signature), (header + "." + body).encode(), padding.PKCS1v15(), hashes.SHA256())
        claims = json.loads(decode(body))
        self.assertEqual(claims["iss"], "123")
        self.assertLessEqual(claims["exp"] - claims["iat"], 600)
        self.assertEqual(self.parameter_requests, [{"Name": "/stock/scheduler/key", "WithDecryption": True}])

    def test_broad_token_permission_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "unexpectedly broad"):
            self.token(permissions={"actions": "write", "contents": "write"})

    def test_private_repo_paid_runner_boundary_is_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "free-runner boundary changed"):
            self.token(private=True)


if __name__ == "__main__":
    unittest.main()
