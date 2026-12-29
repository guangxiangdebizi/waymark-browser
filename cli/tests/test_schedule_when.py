"""When a schedule runs, said in words (`schedules when`, `--when`), and what the operating system's entries and `waymark run` make of the kinds that no clock starts."""
import argparse
import contextlib
import io
import json
import os
import plistlib
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from waymark_browser import app, cli, job_run, os_schedules
from waymark_browser.cli import build_parser
from waymark_browser.client import WaymarkError
from waymark_browser.commands.recipes_cmd import recipes
from waymark_browser.commands.schedules_cmd import schedules

SAID = {"id": "s1", "revision": "r2", "said": "every day at 08:30 (Asia/Shanghai)", "next": ["2026-12-29T00:30:00.000Z"]}


class FakeClient:
    def __init__(self, **answers):
        self.answers, self.calls = answers, []

    def api(self, path, body=None, method=None):
        self.calls.append((path, body))
        answer = self.answers.get(path.replace("/", "_"), SAID)
        return answer(body) if callable(answer) else answer


class SentencesTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.plan = Path(folder.name) / "plan.json"
        self.plan.write_text(json.dumps({"name": "Prices", "url": "https://shop.example/", "time": "09:00", "days": [1], "timezone": "Asia/Shanghai"}), encoding="utf-8")

    def ask(self, *words, **answers):
        client = FakeClient(**answers)
        return schedules(client, build_parser().parse_args(["schedules", *words])), client.calls

    def test_a_sentence_is_tried_out(self):
        answer, calls = self.ask("when", "every day 08:30", "--timezone", "Asia/Shanghai", "--for", "s1")
        self.assertEqual((answer["said"], calls), (SAID["said"], [("schedules/when", {"text": "every day 08:30", "timezone": "Asia/Shanghai", "id": "s1"})]))
        problem = {"code": "NO_TIME", "message": "At what time?", "examples": ["every day at 08:30", "every 6 hours"]}
        with self.assertRaises(WaymarkError) as said:
            self.ask("when", "every day", schedules_when={"problem": problem})
        self.assertEqual((str(said.exception), said.exception.code), ("At what time? Try: every day at 08:30; or: every 6 hours.", "NO_TIME"))

    def test_words_take_the_place_of_the_times_in_the_file(self):
        _, calls = self.ask("create", "--file", str(self.plan), "--when", "every day 08:30")
        self.assertEqual(calls, [("schedules", {"name": "Prices", "url": "https://shop.example/", "timezone": "Asia/Shanghai", "when": "every day 08:30"})])
        _, calls = self.ask("create", "--file", str(self.plan))
        self.assertEqual((calls[0][1]["time"], "when" in calls[0][1]), ("09:00", False))

    def test_another_time_needs_no_file_and_a_file_needs_the_revision(self):
        self.assertEqual(self.ask("edit", "a1", "--when", "every 15 minutes")[1], [("schedules/a1", {"when": "every 15 minutes"})])
        self.assertEqual(self.ask("edit", "a1", "--when", "every 15 minutes", "--revision", "r1")[1], [("schedules/a1", {"when": "every 15 minutes", "revision": "r1"})])
        self.assertEqual(self.ask("edit", "a1", "--file", str(self.plan), "--revision", "r1")[1][0][1]["revision"], "r1")
        for words, why in ((("edit", "a1"), "give --when"), (("edit", "a1", "--file", str(self.plan)), "needs --revision")):
            with self.assertRaisesRegex(SystemExit, why):
                self.ask(*words)

    def test_an_automation_says_how_the_words_were_understood(self):
        plan = {"id": "s1", "name": "Low stock", "enabled": True, "timezone": "Asia/Shanghai", "time": "08:30", "days": [1, 2, 3, 4, 5, 6, 7], "said": SAID["said"], "recipe": {"id": "mine.stock"}}
        out = recipes(FakeClient(schedules={"items": [plan]}), build_parser().parse_args(["recipes", "schedule", "mine.stock", "--when", "每天 8 点半"]), False)
        self.assertIn("\n  every day at 08:30 (Asia/Shanghai)\n", out)


ENTRY = {"schedule": "0a1b2c3d-1", "name": "Prices", "label": "waymark-0a1b2c3d", "minute": 7, "every": 15, "env": {}, "command": ["python3", "-m", "waymark_browser", "run", "0a1b2c3d-1", "--if-due", "--exit"]}


class Host:
    """An operating system's list of entries."""
    name = "stand-in"

    def __init__(self) -> None:
        self.made, self.removed = [], []

    def install(self, entry):
        self.made.append((entry["minute"], entry["every"]))
        return []

    def remove(self, entry):
        self.removed.append(entry["schedule"])

    def present(self, entry):
        return True

    def note(self):
        return None


class EntriesTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.host, self.plan = Host(), {"id": "0a1b2c3d-1", "name": "Prices", "enabled": True, "minute": 7, "every": 60}
        self.answer = lambda: {"plan": dict(self.plan)}
        for patch in (mock.patch.dict(os.environ, {"WAYMARK_HOME": folder.name}), mock.patch.object(os_schedules, "system", lambda: self.host),
                      mock.patch.object(job_run, "ask_files", lambda *a: self.answer()), mock.patch.object(app, "find_app_dir", lambda *a: Path(folder.name))):
            patch.start()
            self.addCleanup(patch.stop)

    def cli(self, *words, code=0):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            self.assertEqual(cli.main(list(words)), code)
        return json.loads(out.getvalue()) if out.getvalue() else err.getvalue()

    def test_what_comes_within_the_hour_is_asked_for_that_often(self):
        self.assertIn("OnCalendar=*-*-* *:07/15:00\n", os_schedules.Systemd().units(ENTRY)["waymark-0a1b2c3d.timer"])
        self.assertIn("OnCalendar=*-*-* *:07:00\n", os_schedules.Systemd().units({**ENTRY, "every": 60})["waymark-0a1b2c3d.timer"])
        self.assertEqual(plistlib.loads(plistlib.dumps(os_schedules.Launchd.plist(ENTRY)))["StartCalendarInterval"], [{"Minute": 7}, {"Minute": 22}, {"Minute": 37}, {"Minute": 52}])
        xml = os_schedules.TaskScheduler.xml(ENTRY, datetime(2026, 12, 23, 18, 30, 12))
        self.assertIn("<Interval>PT15M</Interval>", xml)
        self.assertIn("<StartBoundary>2026-12-23T17:07:00</StartBoundary>", xml)

    def test_an_entry_goes_along_with_an_edit_and_an_older_one_knows_the_hour(self):
        self.assertIn("every hour at minute 7,", self.cli("schedules", "install", "Prices")["asks"])
        known = os_schedules.entries()
        del known["0a1b2c3d-1"]["every"]  # as an earlier version wrote it
        os_schedules.run_files.write_whole(os_schedules.manifest_file(), {"entries": known})
        os_schedules.refresh(self.plan)
        self.assertEqual(self.host.made, [(7, 60)])
        os_schedules.refresh({**self.plan, "minute": 0, "every": 5})
        self.assertEqual(self.host.made, [(7, 60), (0, 5)])
        self.assertIn("every 5 minutes, and", self.cli("schedules", "installed")["entries"][0]["asks"])

    def test_the_entry_of_a_schedule_in_the_trash_goes_by_itself(self):
        self.cli("schedules", "install", "Prices")

        def trashed():
            raise WaymarkError('"Prices" is in the trash, so it does not run.', code="USAGE", data={"code": "IN_TRASH"})
        self.answer = trashed
        self.assertNotIn("removed", self.cli("run", "0a1b2c3d-1", code=2), "asked by a person: nothing was installed for that")
        self.assertEqual(self.host.removed, [])
        self.assertIn("The entry that asked for it is removed too", self.cli("run", "0a1b2c3d-1", "--if-due", "--exit", code=2))
        self.assertEqual((self.host.removed, os_schedules.entries()), (["0a1b2c3d-1"], {}))
        self.assertNotIn("removed", self.cli("run", "0a1b2c3d-1", "--if-due", "--exit", code=2))


class Browser:
    """The Waymark that a run started, with schedules that follow each other: A, then B and C, and D after B. E follows A and is off."""
    def __init__(self) -> None:
        self.plans = {"B": "A", "C": "A", "D": "B", "E": "A"}
        self.due, self.runs, self.bodies, self.process, self.dies_with = set(), [], [], mock.Mock(**{"poll.return_value": None}), None
        self.after = {"A": {"B", "C"}, "B": {"D"}}

    def api(self, path, body=None, method=None):
        if path == "schedules":
            return {"items": [{"id": "A", "name": "Fetch"}, *({"id": plan, "name": f"Plan {plan}", "enabled": plan != "E", "follows": {"schedule": before, "state": "on"}, **({"nextAt": "2026-12-28T08:00:00.000Z"} if plan in self.due | {"E"} else {})} for plan, before in self.plans.items())]}
        _, plan, act, *_ = path.split("/")
        if act == "run":
            self.bodies.append((plan, body))
            if body["due"] and plan not in self.due and plan != "A":
                return {"run": None}
            self.due.discard(plan)
            self.runs.append(plan)
            return {"run": f"run-{plan}"}
        if plan == self.dies_with:
            self.process.poll.return_value = 9
            raise WaymarkError("connection refused")
        self.due |= self.after.get(plan, set())
        return {"run": f"run-{plan}", "status": "failed" if plan == "C" else "succeeded", "message": f"{plan} has ended", "rows": 2}


class WhatComesAfterTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.browser = Browser()
        for patch in (mock.patch.dict(os.environ, {"WAYMARK_HOME": folder.name}), mock.patch.object(app, "find_app_dir", lambda *a: Path(folder.name)),
                      mock.patch.object(job_run, "ask_files", lambda directory, target, *a: {"dataDir": folder.name, "instance": "0123456789abcdef", "due": True, "plan": {"id": target, "name": "Fetch", "enabled": True, "minute": 0, "minutes": 400 if target == "D" else 3}}),
                      mock.patch.object(job_run.Run, "close", lambda run: {"closed": True, "left": []})):
            patch.start()
            self.addCleanup(patch.stop)

    def run_of(self, until=None, owned=True):
        run = job_run.Run(argparse.Namespace(target="A", until=until, app_dir=None, data=None, if_due=True, memory=0, home=None))
        run.client = self.browser

        def connect():
            run.owned = self.browser if owned else None
        run.connect = connect
        return run

    def test_what_follows_runs_in_the_same_waymark_and_what_follows_that(self):
        run = self.run_of()
        before = run.left()
        receipt = run()
        self.assertEqual(self.browser.runs, ["A", "B", "C", "D"])
        self.assertEqual((receipt["outcome"], receipt["schedule"], receipt["scheduleRun"], job_run.exit_code(receipt)), ("done", "A", "run-A", 0), "the receipt is that of the schedule that was asked for")
        self.assertEqual([(done["name"], done["outcome"], done["message"]) for done in receipt["followedBy"]], [("Plan B", "done", "B has ended"), ("Plan C", "failed", "C has ended"), ("Plan D", "done", "D has ended")])
        self.assertIn("After it, Plan C: failed. C has ended", job_run.summary({**receipt, "seconds": 1}))
        self.assertGreater(run.left(), before + 200 * 60, "a chain has the time of each of its schedules")
        self.assertEqual(json.loads(Path(receipt["receipt"]).read_text(encoding="utf-8"))["followedBy"], receipt["followedBy"])

    def test_the_time_box_holds_for_all_of_them(self):
        run = self.run_of(until="50m")
        run()
        self.assertTrue(all(0 < body["minutes"] <= 50 for _, body in self.browser.bodies))
        self.browser = Browser()
        run = self.run_of(until="50m")
        with mock.patch.object(job_run.Run, "outcome", lambda self, schedule, record: setattr(self, "deadline", 0) or {"outcome": "done", "message": "ok", "schedule": schedule}):
            self.assertNotIn("followedBy", run())
        self.assertEqual((self.browser.runs, self.browser.due), (["A"], {"B", "C"}), "they stay due")

    def test_an_open_waymark_sees_to_them_itself(self):
        self.assertNotIn("followedBy", self.run_of(owned=False)())
        self.assertEqual(self.browser.runs, ["A"])

    def test_a_waymark_that_goes_away_costs_no_result(self):
        self.browser.dies_with = "B"
        receipt = self.run_of()()
        self.assertEqual((receipt["outcome"], [(done["name"], done["code"]) for done in receipt["followedBy"]]), ("done", [("Plan B", "DIED")]))
        self.browser = Browser()
        run = self.run_of()
        with mock.patch.object(job_run.Run, "follower", side_effect=job_run.Interrupted):
            receipt = run()
        self.assertEqual((receipt["outcome"], receipt["followedBy"][0]["code"]), ("done", "INTERRUPTED"))


if __name__ == "__main__":
    unittest.main()
