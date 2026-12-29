"""Update timer contract. No test talks to Task Scheduler."""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from waymark_browser import update_schedule as timer
from waymark_browser.client import WaymarkError


class UpdateSchedule(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name).resolve()
        self.home = root / "home & spaces \u4e2d"
        self.python = root / "Python & Tools" / "pythonw.exe"
        self.python.parent.mkdir()
        self.python.touch()
        self.entries = {}
        self.calls = []
        for mock in (patch.object(timer, "WINDOWS", True), patch.dict(os.environ, {"SystemRoot": str(root)}),
                     patch.object(timer.os_schedules, "own_account", return_value="S-1-5-21-123"),
                     patch.object(timer.os_schedules, "quiet_python", return_value=str(self.python)),
                     patch.object(subprocess, "run", side_effect=self.invoke)):
            mock.start()
            self.addCleanup(mock.stop)

    def invoke(self, command, **kw):
        self.calls.append((command, kw))
        if command[0] == str(self.python):
            self.assertEqual(kw["cwd"], self.python.parent)
            self.assertEqual(command[1:3], ["-E", "-c"])
            self.assertNotIn("-m", command, "probe the parser; never run the updater on enrollment")
            return subprocess.CompletedProcess(command, 0, "", "")
        self.assertEqual(command[-1], timer._MANAGE)
        self.assertNotIn(str(self.home), command[-1])
        env = kw["env"]
        name = env["WM_TIMER_NAME"]
        op = env["WM_TIMER_OP"]
        if op == "install":
            self.entries[name] = ET.fromstring(env["WM_TIMER_XML"])
        elif op == "remove":
            self.entries.pop(name, None)
        else:
            self.assertEqual(op, "status")
        return subprocess.CompletedProcess(command, 0, "present" if name in self.entries else "absent", "")

    def test_install_has_no_release_path_and_catches_up_without_interrupting_work(self):
        with patch.object(timer, "datetime") as clock:
            clock.now.return_value = datetime(2026, 12, 31, 23, 59, 13)
            timer.install(self.home, 6)
        ((name, doc),) = self.entries.items()
        values = {e.tag.split("}")[-1]: e.text for e in doc.iter()}
        self.assertEqual(values["Source"], name)
        self.assertEqual(values["StartBoundary"], "2027-01-01T00:00:13")
        self.assertEqual(values["Interval"], "PT6H")
        self.assertEqual(values["UserId"], "S-1-5-21-123")
        self.assertEqual(values["RunLevel"], "LeastPrivilege")
        self.assertEqual(values["LogonType"], "InteractiveToken")
        self.assertEqual(values["MultipleInstancesPolicy"], "IgnoreNew")
        self.assertEqual(values["StartWhenAvailable"], "true")
        self.assertEqual(values["ExecutionTimeLimit"], "PT0S")
        self.assertEqual(values["StopIfGoingOnBatteries"], "false")
        self.assertEqual(values["Command"], str(self.python))
        self.assertEqual(values["WorkingDirectory"], str(self.python.parent))
        self.assertEqual(values["Arguments"], f'-E -m waymark_browser update run --scheduled --home "{self.home}"')

    def test_home_identity_idempotent_install_change_and_remove(self):
        self.assertFalse(timer.registered(self.home))
        timer.install(self.home, 1)
        timer.install(self.home / ".." / self.home.name, 1)
        timer.install(self.home, 744)
        self.assertEqual(len(self.entries), 1)
        self.assertEqual(next(iter(self.entries.values())).findtext(".//{*}Interval"), "PT744H")
        other = self.home.parent / "other"
        timer.install(other, 12)
        self.assertEqual(len(self.entries), 2)
        timer.remove(self.home)
        timer.remove(self.home)
        self.assertFalse(timer.registered(self.home))
        self.assertTrue(timer.registered(other))

    def test_unsupported_or_invalid_input_never_registers(self):
        for value in (False, 0, -1, 1.5, 745):
            with self.assertRaisesRegex(WaymarkError, "hours"):
                timer.install(self.home, value)
        with patch.object(timer, "WINDOWS", False):
            self.assertFalse(timer.registered(self.home))
            with self.assertRaisesRegex(WaymarkError, "Windows"):
                timer.install(self.home, 6)
        with patch.object(timer.os_schedules, "quiet_python", return_value="python.exe"):
            with self.assertRaisesRegex(WaymarkError, "pythonw.exe"):
                timer.install(self.home, 6)
        self.assertFalse(self.calls)

    def test_missing_installed_cli_stops_before_task_management(self):
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "missing module")) as run:
            with self.assertRaisesRegex(WaymarkError, "Install a Waymark CLI"):
                timer.install(self.home, 6)
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0][0], str(self.python))

    def test_management_failure_is_not_silently_reported_as_absent(self):
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1, "", "unrelated task")):
            for operation in (timer.registered, timer.remove):
                with self.assertRaisesRegex(WaymarkError, "unrelated task"):
                    operation(self.home)
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            with self.assertRaisesRegex(WaymarkError, "did not confirm"):
                timer.remove(self.home)
