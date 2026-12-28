"""#89: the log of `waymark start` does not grow without a limit, and one list says what a profile copy leaves out."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from waymark_browser import app, app_log

REPO = Path(__file__).resolve().parents[2]


class AppLogTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.log = Path(temp.name) / "logs" / "app.log"

    def fill(self, text, size=app_log.MAX_BYTES):
        self.log.parent.mkdir(exist_ok=True)
        self.log.write_text(text * size)

    def test_a_full_log_moves_on_and_three_older_ones_stay(self):
        for text in "abcde":
            self.fill(text, 100)
            self.assertTrue(app_log.rotate(self.log, 100))
            self.assertFalse(self.log.exists())
        self.assertEqual([self.log.with_name(f"app.log.{n}").read_text()[0] for n in (1, 2, 3)], ["e", "d", "c"])
        self.assertFalse(self.log.with_name("app.log.4").exists())

    def test_a_log_below_the_limit_or_missing_stays(self):
        self.assertFalse(app_log.rotate(self.log))
        self.fill("a", 100)
        self.assertFalse(app_log.rotate(self.log))
        self.assertEqual(len(self.log.read_text()), 100)

    def test_a_log_another_instance_holds_does_not_stop_the_start(self):
        self.fill("a")
        with patch.object(app_log.os, "replace", side_effect=PermissionError(32, "in use")):
            log, _ = app_log.open_log(self.log)
        log.close()
        self.assertEqual(self.log.stat().st_size, app_log.MAX_BYTES)

    def test_a_child_goes_on_at_the_start_of_a_log_that_was_emptied(self):
        log, appends = app_log.open_log(self.log)
        self.assertTrue(appends)
        code = "import sys,os\nprint('x' * 5000, flush=True)\nos.truncate(sys.argv[1], 0)\nprint('after', flush=True)"
        subprocess.run([sys.executable, "-c", code, str(self.log)], stdout=log, check=True)
        log.close()
        self.assertEqual(self.log.read_text().strip(), "after", "no hole as long as the old log")

    def test_start_names_the_log_to_the_app_only_when_it_may_empty_it(self):
        directory = self.log.parent.parent / "app"
        (directory / "dist" / "app").mkdir(parents=True)
        (directory / "dist" / "app" / "launcher.js").write_text("")
        for appends in (True, False):
            with self.subTest(appends=appends), patch.dict(os.environ, {"WAYMARK_HOME": str(self.log.parent.parent), "WAYMARK_LOG_FILE": "old", "DISPLAY": ":0"}), \
                    patch.object(app, "find_app_dir", return_value=directory), patch.object(app, "tool", return_value="node"), \
                    patch.object(app, "has_ddddocr", return_value=False), patch.object(app, "Client") as client, \
                    patch.object(app, "open_log", return_value=(subprocess.DEVNULL, appends)), patch.object(app.subprocess, "Popen") as popen, patch("builtins.print"):
                client.return_value.health.side_effect = [None, {"ok": True}]
                client.return_value.url = "http://127.0.0.1:9590"
                popen.return_value.poll.return_value = None
                popen.return_value.pid = 1
                app.start(None, 9590, False, 1, None)
                self.assertEqual(popen.call_args.kwargs["env"].get("WAYMARK_LOG_FILE"), str(self.log.resolve()) if appends else None)


@unittest.skipUnless((REPO / "scripts" / "upgrade_windows.py").is_file(), "needs the repository's scripts")
class OneListTests(unittest.TestCase):
    def test_the_upgrade_leaves_out_what_the_app_says(self):
        sys.path.insert(0, str(REPO / "scripts"))
        import upgrade_windows
        listed = json.loads((REPO / "src" / "core" / "state" / "profileCaches.json").read_text())
        self.assertEqual(upgrade_windows.CACHES, (*listed["cache"], *listed["lock"]))
        self.assertLessEqual({"Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache", "GrShaderCache", "ShaderCache",
                              "LOCK", "lockfile", "SingletonLock", "waymark-userdata.lock"}, set(upgrade_windows.CACHES), "nothing it left out before is copied now")


if __name__ == "__main__":
    unittest.main()
