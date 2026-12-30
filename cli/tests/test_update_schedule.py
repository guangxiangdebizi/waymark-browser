"""Update timer contract. No test talks to Task Scheduler."""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from waymark_browser import cli, update_schedule as timer
from waymark_browser.client import WaymarkError


class QuietTick(unittest.TestCase):
    def test_scheduled_tick_preserves_exit_code_without_standard_streams(self):
        with tempfile.TemporaryDirectory() as home, patch.multiple(sys, stdin=None, stdout=None, stderr=None):
            args = ["update", "run", "--scheduled", "--home", home]
            self.assertEqual(cli.main(args), 0)  # No policy: disabled, no network or task registration.
            self.assertEqual(cli.main([*args, "--retry"]), 1)  # Only manual runs can retry.
            with patch.object(cli, "run", side_effect=BrokenPipeError):
                self.assertEqual(cli.main(args), 1)

    @unittest.skipUnless(os.name == "nt", "Windows scheduled interpreter")
    def test_detached_pythonw_exits_cleanly_for_disabled_home(self):
        quiet = Path(sys.executable).with_name("pythonw.exe")
        if not quiet.is_file():
            self.skipTest("No pythonw.exe beside this interpreter")
        with tempfile.TemporaryDirectory() as home:
            args = [str(quiet), "-E", "-m", "waymark_browser", "update", "run", "--scheduled", "--home", home]
            # DETACHED_PROCESS without redirected pipes reproduces the scheduler's lack of standard handles.
            tick = subprocess.run(args, cwd=Path(__file__).resolve().parents[1] / "src",
                                  creationflags=0x00000008, close_fds=True, timeout=30)
            self.assertEqual(tick.returncode, 0)


    @unittest.skipUnless(os.name == "nt", "consoles of Windows")
    def test_what_a_scheduled_command_starts_opens_no_window(self):
        quiet = Path(sys.executable).with_name("pythonw.exe")
        if not quiet.is_file():
            self.skipTest("No pythonw.exe beside this interpreter")
        # A child that has a console shares it or has one of its own; the second is a window on the desktop.
        code = """if 1:
            import ctypes, runpy, subprocess, sys
            home, python = sys.argv.pop(), sys.argv.pop()
            sys.argv[1:] = ["update", "run", "--scheduled", "--home", home]
            try:
                runpy.run_module("waymark_browser", run_name="__main__")
            except SystemExit as done:
                assert not done.code
            look = "import ctypes; print(ctypes.windll.kernel32.GetConsoleCP(), ctypes.windll.kernel32.GetConsoleWindow())"
            open(home + "/said", "wb").write(subprocess.check_output([python, "-c", look]))"""
        with tempfile.TemporaryDirectory() as home:
            done = subprocess.run([str(quiet), "-c", code, sys.executable, home], cwd=Path(__file__).resolve().parents[1] / "src",
                                  creationflags=0x00000008, close_fds=True, timeout=60)
            self.assertEqual(done.returncode, 0)
            page, window = (Path(home) / "said").read_text().split()
        self.assertNotEqual(page, "0", "it has a console, as a script with chcp needs")
        self.assertEqual(window, "0", "without a window")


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
        self.real_run = subprocess.run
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
        self.assertEqual(timer.state(self.home), "absent")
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
        self.assertEqual((timer.state(self.home), timer.state(other)), ("absent", "present"))

    def test_unsupported_or_invalid_input_never_registers(self):
        for value in (False, 0, -1, 1.5, 745):
            with self.assertRaisesRegex(WaymarkError, "hours"):
                timer.install(self.home, value)
        with patch.object(timer, "WINDOWS", False):
            self.assertEqual(timer.state(self.home), "absent")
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
            for operation in (timer.state, timer.remove):
                with self.assertRaisesRegex(WaymarkError, "unrelated task"):
                    operation(self.home)
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")):
            with self.assertRaisesRegex(WaymarkError, "did not confirm"):
                timer.remove(self.home)

    @unittest.skipUnless(os.name == "nt", "PowerShell")
    def test_a_task_whose_python_was_removed_does_not_count_as_there(self):
        """The script itself, with a stand-in for the COM object: Task Scheduler is not asked."""
        fake = """
function New-Object {
    $action = [pscustomobject]@{ Path = $env:TEST_PATH; Arguments = $env:WM_TIMER_ARGS }
    $actions = [pscustomobject]@{ Count = 1; One = $action } | Add-Member ScriptMethod Item { $this.One } -PassThru
    $definition = [pscustomobject]@{ RegistrationInfo = [pscustomobject]@{ Source = $env:WM_TIMER_NAME }; Actions = $actions }
    $folder = [pscustomobject]@{ Task = [pscustomobject]@{ Enabled = $env:TEST_ON -eq '1'; Definition = $definition } } | Add-Member ScriptMethod GetTask { $this.Task } -PassThru
    [pscustomobject]@{ Folder = $folder } | Add-Member ScriptMethod Connect {} -PassThru | Add-Member ScriptMethod GetFolder { $this.Folder } -PassThru
}
"""
        real = Path(os.environ["COMSPEC"]).parent / "WindowsPowerShell/v1.0/powershell.exe"

        def said(path, on="1"):
            env = {**os.environ, "SystemRoot": str(Path(os.environ["COMSPEC"]).parents[1]), "WM_TIMER_OP": "status", "WM_TIMER_NAME": "n", "WM_TIMER_ARGS": "a", "TEST_PATH": str(path), "TEST_ON": on}
            return self.real_run([str(real), "-NoProfile", "-NonInteractive", "-Command", fake + timer._MANAGE], env=env, capture_output=True, text=True, timeout=60).stdout.strip()
        self.assertEqual([said(self.python), said(self.python.with_name("gone.exe")), said(self.python, "0")], ["present", "stale", "absent"])
