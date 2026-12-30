"""`waymark service`: instances come back after the computer restarted (#221)."""
from __future__ import annotations

import contextlib
import io
import json
import os
import plistlib
import subprocess
import sys
import tempfile
import time
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from waymark_browser import app, instance_files, instances, os_schedules, service
from waymark_browser.client import WaymarkError


class Host:
    """An operating system that keeps its entries in a list."""
    name = "test"

    def __init__(self, refuses=False):
        self.entries, self.refuses = {}, refuses

    def install(self, entry):
        if self.refuses:
            raise WaymarkError("refused", code="ERROR")
        self.entries[entry["label"]] = entry
        return []

    def remove(self, entry):
        self.entries.pop(entry["label"], None)

    def present(self, entry):
        return entry["label"] in self.entries

    def note(self):
        return None


class Service(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home, self.host, self.up = Path(folder.name), Host(), {}
        for patcher in (patch.dict(os.environ, {"WAYMARK_HOME": folder.name}), patch.object(os_schedules, "system", lambda: self.host), patch.object(service, "version_at", self.up.get)):
            patcher.start()
            self.addCleanup(patcher.stop)
        (self.home / "app.json").write_text(json.dumps({"app_dir": "C:/app", "url": "http://127.0.0.1:9510"}))

    def start(self, at=None, works=True):
        def starter(target):
            if not works:
                raise WaymarkError("it ended at once", code="ERROR")
            self.up[target["port"]] = "1.0"
        return service.start_all(now=lambda: at or time.time(), starter=starter, version=self.up.get)

    def test_install_start_status_remove(self):
        installed = service.install(None)
        self.assertEqual((installed["installed"], [item["port"] for item in installed["instances"]]), (True, [9510]))
        self.assertEqual(self.host.entries[service.LABEL]["command"][-4:], ["service", "start", "--home", str(self.home)])
        self.assertEqual([item["state"] for item in self.start()], ["started"])
        self.assertEqual([item["state"] for item in self.start()], ["running"], "what runs is left alone")
        self.assertEqual(service.status(version=self.up.get)["last"]["results"][0]["state"], "running")
        self.assertEqual(service.remove(), {"removed": True})
        self.assertEqual((self.host.entries, service.file().exists(), service.status()["installed"]), ({}, False, False))
        self.assertEqual(service.remove(), {"removed": False}, "again is no error")

    def test_three_starts_within_an_hour_are_enough(self):
        service.install(None)
        begin = time.time()
        for minute in (0, 5, 10):
            self.assertEqual(self.start(begin + minute * 60)[0]["state"], "started")
            self.up.clear()
        held = self.start(begin + 15 * 60)[0]
        self.assertEqual((held["state"], self.up), ("held", {}))
        self.assertIn("3 times within an hour", held["reason"])
        self.assertIn("9510: It was started 3 times", service.problem(), "waymark doctor says so")
        self.assertEqual(self.start(begin + 3 * 3600)[0]["state"], "started", "later it is tried again")
        self.assertIsNone(service.problem())

    def test_one_that_does_not_start_stops_no_other(self):
        service.install(None)
        service.remember(targets=[{"port": 1}, {"port": 2}])
        with patch.object(service, "start_one"):
            results = service.start_all(starter=lambda target: self.up.update({2: "1.0"}) if target["port"] == 2 else (_ for _ in ()).throw(SystemExit("no")), version=self.up.get)
        self.assertEqual([(item["port"], item["state"]) for item in results], [(1, "failed"), (2, "started")])

    def test_a_refused_entry_leaves_nothing_and_an_unknown_port_is_named(self):
        self.host.refuses = True
        with self.assertRaisesRegex(WaymarkError, "refused"):
            service.install(None)
        self.assertEqual(service.read()["targets"], [])
        self.host.refuses = False
        service.install(None)
        self.host.refuses = True
        with self.assertRaisesRegex(WaymarkError, "refused"):
            service.install(None)
        self.assertEqual([item["state"] for item in self.start()], ["started"], "the entry of the install before is there, and starts what it did")
        with self.assertRaisesRegex(WaymarkError, "No instance is known at 1. Known: 9510"):
            service.install([1])
        (self.home / "app.json").unlink()
        with self.assertRaisesRegex(WaymarkError, "nothing to start"):
            service.install(None)

    def test_an_entry_whose_python_was_removed_is_noticed(self):
        """An update of Python, or a virtual environment that was deleted: the task stays, and Windows says nothing."""
        service.install(None)
        self.assertEqual((service.status()["notes"], service.problem()), ([], None))
        gone = str(self.home / "Python312" / "pythonw.exe")
        entry = service.read()["entry"]
        service.remember(entry={**entry, "command": [gone, *entry["command"][1:]]})
        self.assertRegex(service.status()["notes"][0], r"starts .*pythonw\.exe, which is gone\. Run `waymark service install` again")
        self.assertIn("which is gone", service.problem(), "waymark doctor says so")
        with patch.object(self.host, "present", lambda entry: True):
            row = os_schedules.shown({"schedule": "0a1b", "name": "Prices", "label": "x", "system": "test", "minute": 7, "command": [gone]}, self.host)
        self.assertIn("waymark schedules install 0a1b", row["problem"])
        service.install(None)
        self.assertIsNone(service.problem())

    def test_an_instance_that_an_update_has_closed_is_left_to_the_updater(self):
        """An agent whose call found nobody runs `waymark start`. The release from before then took the data, and the update failed."""
        own = self.home / "instances" / "7"
        own.mkdir(parents=True)
        launch_script = own / service.launch_script(7).name
        launch_script.touch()
        looks, launched = [], []

        def probe(url):  # the updater needs three looks to bring it up again
            looks.append(url)
            return {"version": "2.0"} if len(looks) >= 3 else None
        with patch.object(instances.time, "sleep"), patch.object(instances.await_update, "__defaults__", (probe,)), \
                patch.object(service.subprocess, "Popen", side_effect=lambda command, **_: launched.append(command) or SimpleNamespace(poll=lambda: None)), \
                patch.object(service, "version_at", return_value="1.0"):
            with instance_files.switching(own):
                service.start_one({"port": 7})
            self.assertEqual((launched, len(looks)), ([], 3))
            with instance_files.switching(own), patch.object(instances.await_update, "__defaults__", (lambda url: None,)), \
                    self.assertRaisesRegex(WaymarkError, "An update has closed the Waymark at port 7 and starts it again itself"):
                service.start_one({"port": 7}, seconds=-1)
            service.start_one({"port": 7})  # no update any more: as ever
            looks.clear()
            with instance_files.switching(own), patch.object(app, "Client", return_value=SimpleNamespace(url="http://127.0.0.1:7", health=lambda: False)), \
                    patch.object(service.subprocess, "call", side_effect=AssertionError("the release from before was started")), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(app.start(None, 7, True, 5, None), 0, "`waymark start --foreground` waits like the others (#475)")
        self.assertEqual(len(launched), 1)

    def test_an_entry_somebody_deleted_is_noticed(self):
        service.install(None)
        self.host.entries.clear()
        found = service.status()
        self.assertFalse(found["installed"])
        self.assertIn("is gone", found["notes"][0])

    @unittest.skipUnless(os.name == "nt", "Windows")
    def test_upgraded_instances_start_by_their_own_script(self):
        own = self.home / "instances" / "7"
        own.mkdir(parents=True)
        (own / "launch.cmd").write_text(f'@echo off\r\n"{sys.executable}" -c "import pathlib, time; pathlib.Path(\'started\').touch(); time.sleep(2)"\r\n')
        self.assertEqual([item["port"] for item in service.known()], [7, 9510])
        with patch.object(service, "version_at", lambda port: "1.0" if (own / "started").exists() else None):
            service.start_one({"port": 7})
        self.assertTrue((own / "started").exists())
        time.sleep(2.5)  # until the script has ended and lets go of its folder
        (own / "launch.cmd").write_text("@exit /b 3\r\n")
        with self.assertRaisesRegex(WaymarkError, r"ended at once \(code 3\)"):
            service.start_one({"port": 7})


class Entries(unittest.TestCase):
    ENTRY = {"label": "waymark-start", "name": "Start Waymark & more", "at": "sign-in", "env": {"WAYMARK_HOME": "/h"}, "command": ["py", "-m", "waymark_browser", "service", "start"]}

    def test_each_system_starts_it_once_and_leaves_what_it_started_running(self):
        with patch.object(os_schedules, "own_account", lambda: "S-1-5-21-1"):
            xml = ET.fromstring(os_schedules.TaskScheduler.xml(self.ENTRY, None).split("\n", 1)[1])
        space = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}
        self.assertIsNotNone(xml.find(".//t:LogonTrigger/t:UserId", space))
        self.assertIsNone(xml.find(".//t:TimeTrigger", space))
        self.assertEqual(xml.find(".//t:ExecutionTimeLimit", space).text, "PT0S")
        [(name, unit)] = os_schedules.Systemd().units(self.ENTRY).items()
        self.assertEqual(name, "waymark-start.service")
        for line in ("Type=oneshot", "RemainAfterExit=yes", "KillMode=process", "WantedBy=default.target", 'Environment="WAYMARK_HOME=/h"'):
            self.assertIn(line, unit.splitlines())
        plist = plistlib.loads(plistlib.dumps(os_schedules.Launchd.plist(self.ENTRY)))
        self.assertTrue(plist["RunAtLoad"] and plist["AbandonProcessGroup"])
        self.assertNotIn("StartCalendarInterval", plist)

    @unittest.skipUnless(os.name == "nt" and os.environ.get("WAYMARK_TEST_TASKS"), "registers a real task")
    def test_task_scheduler_takes_runs_and_forgets_it(self):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, {"WAYMARK_HOME": folder}):
            mark = Path(folder) / "ran"
            host, entry = os_schedules.TaskScheduler(), {**self.ENTRY, "label": f"waymark-test-{os.getpid()}", "command": [sys.executable, "-c", f"open({str(mark)!r}, 'w')"]}
            try:
                host.install(entry)
                self.assertTrue(host.present(entry))
                subprocess.run(["schtasks", "/Run", "/TN", host.task(entry)], check=True, capture_output=True)
                deadline = time.monotonic() + 20
                while not mark.exists() and time.monotonic() < deadline:
                    time.sleep(0.2)
                ran = mark.exists()
            finally:
                host.remove(entry)
            self.assertFalse(host.present(entry))
            self.assertTrue(ran)


if __name__ == "__main__":
    unittest.main()
