"""A schedule that the system timer starts goes along when Waymark is upgraded to another folder."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from waymark_browser import app, cli, os_schedules

PLAN = {"id": "0a1b2c3d-1", "name": "Prices", "enabled": True, "minute": 7}


class AfterAnUpgrade(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        # The system starts it in a folder of its own, where no app is.
        for patch in (mock.patch.dict(os.environ, {"WAYMARK_HOME": str(self.root / "home")}), mock.patch.object(os, "getcwd", lambda: str(self.root))):
            patch.start()
            self.addCleanup(patch.stop)
        os.environ.pop("WAYMARK_APP_DIR", None)
        self.old, self.new = self.release("releases/0.41.0"), self.release("releases/0.42.0")

    def release(self, name: str) -> Path:
        directory = self.root / name
        directory.mkdir(parents=True)
        (directory / "package.json").write_text(json.dumps({"name": "waymark-browser"}))
        return directory

    def started_by(self, entry: dict) -> Path:
        """The app that the command of the entry runs."""
        words = entry["command"]
        args = cli.build_parser().parse_args(words[words.index("run"):])
        return app.find_app_dir(args.app_dir)

    def test_the_entry_runs_the_release_that_is_installed_now(self):
        app.remember_app_dir(self.old)
        entry = os_schedules.build_entry(PLAN, self.old, None, None)
        self.assertEqual(self.started_by(entry), self.old)
        # The old release stays beside the new one, with a schedule that has not changed since.
        app.remember_app_dir(self.new)
        self.assertEqual(self.started_by(entry), self.new)

    def test_an_app_that_nobody_would_find_is_named(self):
        app.remember_app_dir(self.new)
        self.assertEqual(self.started_by(os_schedules.build_entry(PLAN, self.old, None, None)), self.old)


if __name__ == "__main__":
    unittest.main()
