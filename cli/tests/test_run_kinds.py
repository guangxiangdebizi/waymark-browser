"""`waymark run` takes a schedule of any kind, and for as long as that schedule may run."""
from __future__ import annotations

import argparse
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from waymark_browser import app, job_run

# What src/app/due.ts says of each kind. Only a page and a module name one thing; a list and a recipe have their id.
PLANS = {
    "page": {"id": "11111111-1", "name": "Prices", "enabled": True, "url": "https://shop.example/", "minute": 40, "minutes": 3},
    "module": {"id": "22222222-2", "name": "Prices", "enabled": True, "module": "price-watch", "minute": 40, "minutes": 15},
    "list": {"id": "33333333-3", "name": "Prices", "enabled": True, "minute": 40, "minutes": 35},
    "recipe": {"id": "44444444-4", "name": "Prices", "enabled": True, "minute": 40, "minutes": 300},
}


class RunOfEachKind(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.facts = {"dataDir": str(self.root / "profile"), "instance": "0123456789abcdef"}
        for patch in (mock.patch.dict(os.environ, {"WAYMARK_HOME": str(self.root / "home")}), mock.patch.object(app, "find_app_dir", lambda *a: self.root),
                      mock.patch.object(job_run, "ask_files", lambda *a: self.facts)):
            patch.start()
            self.addCleanup(patch.stop)

    def run_of(self, target: str = "Prices", until: str | None = None, **facts) -> job_run.Run:
        self.facts = {"dataDir": str(self.root / "profile"), "instance": "0123456789abcdef", **facts}
        return job_run.Run(argparse.Namespace(target=target, until=until, app_dir=None, data=None, if_due=True, memory=0, home=None))

    def test_a_schedule_of_any_kind_is_asked_about_and_has_a_folder_of_its_own(self):
        folders = set()
        for kind, plan in PLANS.items():
            with self.subTest(kind):
                run = self.run_of(plan["id"], plan=plan, due=False, code="NOT_DUE", message="It is not its time.")
                receipt = run()
                self.assertEqual((receipt["outcome"], receipt["code"], receipt["job"]), ("nothing", "NOT_DUE", "Prices"))
                self.assertTrue((run.folder / "last-check.json").exists())
                folders.add(run.folder)
        self.assertEqual(len(folders), len(PLANS), "schedules of one name do not share a lock")

    def test_without_a_time_box_a_run_has_the_time_its_schedule_gives_it(self):
        """A run of five hours was stopped after 130 minutes, and its record said that somebody had done it."""
        for kind, least in (("page", 130), ("module", 130), ("list", 130), ("recipe", 300)):
            with self.subTest(kind):
                self.assertGreaterEqual(self.run_of(plan=PLANS[kind], due=True).left(), least * 60 - 5)
        self.assertLess(self.run_of(plan=PLANS["page"], due=True).left(), 140 * 60)
        self.assertLessEqual(self.run_of(until="50m", plan=PLANS["recipe"], due=True).left(), 50 * 60)
        # An app of an earlier version does not say how long.
        older = {key: value for key, value in PLANS["recipe"].items() if key != "minutes"}
        self.assertGreaterEqual(self.run_of(plan=older, due=True).left(), 130 * 60 - 5)

    def test_a_job_in_a_file_keeps_its_own_limit_too(self):
        job = self.root / "long.json"
        job.write_text('{"module": "price-watch", "limitMinutes": 400}', encoding="utf-8")
        self.assertGreaterEqual(self.run_of(str(job)).left(), 400 * 60)
        self.assertGreaterEqual(self.run_of("price-watch", module="price-watch").left(), 130 * 60 - 5)


if __name__ == "__main__":
    unittest.main()
