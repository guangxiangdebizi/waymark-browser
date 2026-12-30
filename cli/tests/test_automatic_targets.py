"""Unattended upgrades (#427). All local services, process queries and launchers are fixtures."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import automatic_targets as auto  # noqa: E402


class AutomaticTargets(unittest.TestCase):
    def mocked(self, module, name, **options):
        change = patch.object(module, name, **options)
        self.addCleanup(change.stop)
        return change.start()

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve() / ".waymark"
        self.old, self.new = self.home / "releases/old", self.home / "releases/new"
        self.root = self.home / "instances/9510"
        self.data = self.root / "data"
        self.profile = self.data / "profile"
        self.profile.mkdir(parents=True)
        self.config = {"server": {"port": 9510}, "browser": {"userDataDir": str(self.profile)},
                       "settingsFile": str(self.data / "settings.json"), "audit": {"directory": str(self.data / "audit")},
                       "taskDirectory": str(self.data / "tasks")}
        self.write(self.root / "config.json", self.config)
        self.write(self.profile / auto.upgrade.DATA_LOCK, {"port": 9510, "pid": 123, "role": "control"})
        (self.root / "launch.cmd").touch()
        for app, version in ((self.old, "1.0.0"), (self.new, "2.0.0")):
            (app / "dist").mkdir(parents=True)
            (app / "dist/index.js").touch()
            (app / "node_modules").mkdir()
            self.write(app / "package.json", {"name": "waymark-browser", "version": version})
        self.write(self.home / "install.json", {"port": 9510, "app_dir": str(self.old)})
        self.health = {"ok": True, "mcp": "/mcp", "pid": 123, "startedAt": "start", "version": "1.0.0", "appDir": str(self.old)}
        self.facts = {"owner": "me", "me": "me", "session": 1, "image": "node.exe", "command": str(self.old / "dist/index.js")}
        self.restart = {"ok": True, "ready": True, "canQuit": True, "blockers": [], "strict": True, "userDataDir": str(self.profile)}
        self.quit_status, self.ready, self.processes = 200, 200, []
        self.quits, self.stopped, self.answer, self.mode = [], False, None, "server"
        self.probe = self.mocked(auto.rollout, "get", return_value=self.health)
        self.calls = self.mocked(auto.upgrade, "call", side_effect=self.call)
        self.mocked(auto.windows_process, "describe", return_value=self.facts)
        self.mocked(auto.windows_process, "environment", return_value={})
        self.mocked(auto.upgrade.Upgrade.__init__, "__kwdefaults__", new={**auto.upgrade.Upgrade.__init__.__kwdefaults__, "running": lambda: self.processes})
        self.gone = self.mocked(auto.upgrade, "process_gone", return_value=True)
        self.commands = self.mocked(auto.subprocess, "run", side_effect=AssertionError("no external processes"))
        self.mocked(auto.upgrade, "snapshot", return_value={"schedules": [], "profiles": [], "refused": []})
        self.state = self.mocked(auto.upgrade.Upgrade, "state", return_value=None)
        self.rehearsal = auto.upgrade.Upgrade.rehearse
        self.trial = self.mocked(auto.upgrade.Upgrade, "rehearse")
        self.start = self.mocked(auto.upgrade.Upgrade, "start", return_value={"pid": 456})
        self.follow = self.mocked(auto.upgrade.start_record, "follow", return_value={"starts": {"to": "2.0.0"}})

    def write(self, path, content):
        path.write_text(json.dumps(content), encoding="utf-8")

    def call(self, port, method, path, body=None, **kwargs):
        self.assertEqual(port, 9510)
        if path == "/health":
            return (0, {}) if self.stopped else (200, self.health)
        if path == "/readyz":
            return (0, {}) if self.stopped else (self.ready, {})
        if path == "/api/window/yield":
            return 200, {}
        if path == "/api/settings":
            return 200, {"mode": self.mode}
        if path in ("/api/restart", "/api/restart?strict=1"):
            return 200, self.restart
        if path == "/api/restart/quit" and method == "POST":
            self.quits.append(body)
            self.stopped = self.quit_status == 200
            if self.stopped:
                (self.profile / auto.upgrade.DATA_LOCK).unlink()
            return self.answer or (self.quit_status, {"ok": self.stopped, "pid": self.health["pid"]})
        raise AssertionError(path)

    def activate(self):
        return auto.activate(self.home, 9510, self.new)

    def test_automatic_worker_and_its_rehearsal_leave_firewall_management_to_the_operator(self):
        job = auto.AutomaticUpgrade(self.home, 9510, self.new, self.health)
        self.assertFalse(job.manage_firewall)
        with patch.object(auto.upgrade, "Upgrade") as trial:
            job.desktop, job.version, job.before = True, "2.0.0", "1.0.0"
            trial.return_value.start.return_value = {"pid": 456}
            with patch.object(auto.upgrade, "call", return_value=(200, {"canQuit": True})):
                self.rehearsal(job)
            self.assertFalse(trial.call_args.kwargs["manage_firewall"])

    def test_registration_not_the_default_port_number_is_the_authority(self):
        self.write(self.home / "install.json", {"app_dir": str(self.home / "app")})
        rows = auto.targets(self.home, "2.0.0")
        self.assertEqual([(row["port"], row["state"]) for row in rows], [(0, "blocked"), (9510, "ready")])
        self.assertEqual(rows[1]["app"], str(self.old))
        self.probe.assert_called_once_with(9510, "/health")
        self.write(self.home / "install.json", {"port": 9511})
        rows = auto.targets(self.home, "2.0.0")
        self.assertEqual(rows[1]["state"], "blocked")
        self.assertNotIn("app", rows[1])
        self.assertFalse(self.quits)

    def test_offline_current_and_ahead_do_not_trigger_restart(self):
        for version, expected in [("1.0.0", "current"), ("0.99.0", "newer")]:
            self.assertEqual(auto.targets(self.home, version), [{"port": 9510, "version": "1.0.0", "state": expected}])
        self.probe.side_effect = ConnectionRefusedError("private text")
        self.assertEqual(self.activate()["state"], "waiting")
        self.calls.assert_not_called()

    def test_unrelated_process_wrong_profile_or_unbacked_data_never_get_a_quit(self):
        for change in ({"owner": "other"}, {"owner": None}, {"command": "unrelated"}):
            with patch.dict(self.facts, change):
                self.assertEqual(self.activate()["state"], "blocked")
        self.calls.assert_not_called()
        with patch.dict(self.restart, {"userDataDir": str(self.home / "other")}):
            self.assertEqual(self.activate()["state"], "blocked")
        self.write(self.root / "config.json", {**self.config, "taskDirectory": str(self.home / "unmanaged")})
        self.assertEqual(self.activate()["state"], "blocked")
        self.write(self.root / "config.json", {**self.config, "browser": {"userDataDir": str(self.home / "unmanaged/profile")}})
        self.assertEqual(self.activate()["state"], "blocked")
        self.trial.assert_not_called()
        self.assertFalse(self.quits)

    def test_incomplete_restart_contract_must_not_be_assumed_safe(self):
        for key in ("strict", "canQuit", "blockers", "ok", "userDataDir"):
            with patch.dict(self.restart):
                del self.restart[key]
                self.assertEqual(self.activate()["state"], "blocked", key)
        for kind in ("busy_tabs", "unsaved_input", "state_unknown", "download", "schedule"):
            with patch.dict(self.restart, {"blockers": [{"kind": kind, "urls": ["private"]}]}):
                row = self.activate()
                self.assertEqual(row["state"], "waiting")
                self.assertNotIn("private", str(row))
        self.trial.assert_not_called()

    def test_work_started_or_listener_changed_while_rehearsing(self):
        self.trial.side_effect = lambda: self.restart.update(ready=False)
        self.assertEqual(self.activate()["state"], "waiting")
        self.restart.update(ready=True)
        self.trial.side_effect = lambda: setattr(self.probe, "return_value", {**self.health, "startedAt": "other"})
        self.assertEqual(self.activate()["state"], "blocked")
        self.assertFalse(self.quits)
        self.start.assert_not_called()

    def test_a_final_refusal_waits_without_a_forced_retry(self):
        self.quit_status = 409
        self.assertEqual(self.activate()["state"], "waiting")
        self.assertEqual(self.quits, [{"strict": True, "force": False, "returns": True, "expectedPid": 123, "expectedStartedAt": "start"}])
        self.start.assert_not_called()

    def test_disabling_during_rehearsal_cancels_the_switch(self):
        row = auto.activate(self.home, 9510, self.new, can_switch=lambda: False)
        self.assertEqual(row["state"], "waiting")
        self.trial.assert_called_once()
        self.assertFalse(self.quits)

    def external(self, name="project"):
        self.data = self.home.parent / name
        self.profile = self.data / "profile"
        self.profile.mkdir(parents=True)
        self.restart["userDataDir"] = str(self.profile)
        self.settings = self.data / "browser-settings.json"
        self.write(self.settings, {})
        self.write(self.profile / "waymark-instance.json", {"version": 1, "id": "test-project"})
        self.write(self.profile / auto.upgrade.DATA_LOCK, {"port": 9510, "pid": 123, "role": "control"})
        self.config.update(browser={"userDataDir": str(self.profile)}, settingsFile=str(self.settings),
                           taskDirectory=str(self.data / "tasks"), audit={"directory": str(self.data / "audit")})
        self.write(self.root / "config.json", self.config)

    def enroll(self):
        pins = auto.enroll_data(self.home, [9510])
        self.assertRegex(pins["9510"], "^[a-f0-9]{64}$")
        self.probe.assert_not_called()
        (self.home / "updates").mkdir()
        self.write(self.home / "updates/policy.json", {"schema": 1, "enabled": True, "external": pins})

    def test_external_data_is_opt_in_and_the_selection_is_pinned_to_the_registration(self):
        self.external()
        self.assertEqual(self.activate()["state"], "blocked")
        self.enroll()
        self.assertEqual(auto.targets(self.home, "2.0.0")[0]["state"], "ready")
        self.external("other")
        self.assertEqual(self.activate()["state"], "blocked")
        self.assertFalse(self.quits)

    def test_enrollment_rejects_unsafe_or_shared_locations_without_network_access(self):
        self.external()
        for path in ("relative/profile", self.home / "nested/profile", Path(self.home.anchor) / "profile"):
            self.write(self.root / "config.json", {**self.config, "browser": {"userDataDir": str(path)}})
            with self.assertRaises(ValueError):
                auto.enroll_data(self.home, [9510])
        self.write(self.root / "config.json", self.config)
        original = Path.lstat
        linked = SimpleNamespace(st_mode=0, st_file_attributes=auto.stat.FILE_ATTRIBUTE_REPARSE_POINT)
        with patch.object(Path, "lstat", lambda path: linked if path == self.data else original(path)):
            with self.assertRaisesRegex(ValueError, "Linked"):
                auto.enroll_data(self.home, [9510])
        other = self.root.parent / "9511"
        other.mkdir()
        self.write(other / "config.json", {**self.config, "server": {"port": 9511}})
        with self.assertRaisesRegex(ValueError, "shared"):
            auto.enroll_data(self.home, [9510])
        self.probe.assert_not_called()

    def test_external_profile_waits_instead_of_omitting_an_open_browser_from_backup(self):
        self.external()
        self.enroll()
        self.restart.update(handover={"profiles": [{"profile": "open"}]})
        self.assertEqual(self.activate()["state"], "waiting")
        self.assertFalse(self.quits)

    def test_the_app_with_external_data_closes_its_browsers_for_the_backup_instead_of_waiting_for_ever(self):
        self.external()
        self.enroll()
        self.mode = "desktop"
        (self.new / "dist/browser/engine/handover").mkdir(parents=True)
        (self.new / "dist/browser/engine/handover/keeperEntry.js").touch()
        self.restart.update(handover={"profiles": [{"profile": "open", "engine": "chrome", "pages": [1]}], "blockers": []})
        self.state.side_effect = lambda action, config: {"files": [str(self.profile), str(self.settings)]} if action == "backup-files" else None
        self.assertEqual(self.activate()["state"], "updated")
        self.assertEqual([body.get("handover") for body in self.quits], [None])

    def test_registered_desktop_data_layout_is_supported(self):
        self.external()
        self.profile = self.data / "electron-profile"
        self.profile.mkdir()
        self.write(self.profile / "waymark-instance.json", {"version": 1, "id": "test-desktop"})
        self.settings = self.data / "electron-settings.json"
        self.write(self.settings, {})
        self.config.update(browser={"userDataDir": str(self.profile)}, settingsFile=str(self.settings),
                           audit={"directory": str(self.data / "electron-audit")})
        self.write(self.root / "config.json", self.config)
        self.enroll()
        self.assertEqual(auto._registration(self.home, 9510), self.profile)

    def test_policy_disabled_after_switch_cannot_prevent_a_safe_rollback(self):
        self.external()
        self.enroll()
        files = [str(self.profile), str(self.settings)]
        self.state.side_effect = lambda action, config: {"files": files} if action == "backup-files" else None

        def start(app, config, version):
            if app == self.new:
                self.write(self.home / "updates/policy.json", {"schema": 1, "enabled": False})
                self.stopped = False
                self.health.update(version=version, pid=456, appDir=str(self.new), startedAt="replacement")
                self.facts.update(command=str(self.new / "dist/index.js"))
                self.write(self.profile / auto.upgrade.DATA_LOCK, {"port": 9510, "pid": 456, "role": "control"})
                raise RuntimeError("new listener did not become ready")
            return {"pid": 789}

        self.start.side_effect = start
        row = auto.activate(self.home, 9510, self.new, can_switch=lambda: not self.quits)
        self.assertEqual(row["state"], "failed")
        self.assertEqual([body["expectedPid"] for body in self.quits], [123, 456])
        self.assertTrue(all(body["force"] is False for body in self.quits))
        self.assertEqual([call.args[0] for call in self.start.call_args_list], [self.new, self.old])

    def test_external_backup_keeps_registered_state_but_never_the_whole_project(self):
        self.external()
        self.enroll()
        (self.data / "tasks").mkdir()
        schedule = self.data / "tasks/schedules-instance.sqlite"
        schedule.write_bytes(b"schedules")
        (self.data / "other.txt").touch()
        (self.data / "tasks/other.txt").touch()
        (self.profile / "session").write_bytes(b"kept")
        files = [str(self.profile), str(schedule), str(self.settings)]
        self.state.side_effect = lambda action, config: {"files": files} if action == "backup-files" else None
        self.assertEqual(self.activate()["state"], "updated")
        backup, = (self.root / "backups").glob("1.0.0-*")
        self.assertEqual((backup / "profile/session").read_bytes(), b"kept")
        self.assertEqual((backup / "tasks/schedules-instance.sqlite").read_bytes(), b"schedules")
        self.assertTrue((backup / "browser-settings.json").is_file())
        self.assertEqual(list(backup.rglob("other.txt")), [])

    def test_external_backup_rejects_parent_directory_and_recovers_without_starting_the_candidate(self):
        self.external()
        self.enroll()
        files = [str(self.profile), str(self.settings), str(self.data)]
        self.state.side_effect = lambda action, config: {"files": files} if action == "backup-files" else None
        self.assertEqual(self.activate()["state"], "failed")
        self.start.assert_called_once_with(self.old, self.root / "config.json", "1.0.0")
        self.follow.assert_not_called()

    def test_reuses_normal_backup_and_in_place_activation(self):
        (self.data / "settings.json").write_text("{}")
        self.assertEqual(self.activate(), {"port": 9510, "state": "updated", "version": "2.0.0"})
        self.assertEqual(len(list((self.root / "backups").glob("*/settings.json"))), 1)
        self.start.assert_called_once_with(self.new, self.root / "config.json", "2.0.0")
        self.follow.assert_called_once()

    def test_partial_cli_failure_is_visible_but_sanitized(self):
        self.follow.return_value = {"commandLine": {"left": "private"}}
        row = self.activate()
        self.assertEqual((row["state"], row["version"]), ("blocked", "2.0.0"))
        self.assertNotIn("private", str(row))

    def test_failed_rehearsal_is_quarantinable_and_never_exposes_logs(self):
        self.trial.side_effect = RuntimeError("private")
        row = self.activate()
        self.assertEqual(row["state"], "failed")
        self.assertNotIn("private", str(row))
        self.assertFalse(self.quits)

    def test_failed_start_restores_old_version_when_the_replacement_is_gone(self):
        self.start.side_effect = [RuntimeError("private"), {"pid": 987}]
        self.assertEqual(self.activate()["state"], "failed")
        self.assertEqual([call.args[0] for call in self.start.call_args_list], [self.new, self.old])
        self.follow.assert_not_called()

    def answers(self, **health):
        self.health = self.probe.return_value = {**self.health, **health}

    def replacement(self, **became):
        """A new release that took the data and then did not get ready; the old one starts as usual."""
        def start(app, config, version):
            if app == self.new:
                self.write(self.profile / auto.upgrade.DATA_LOCK, {"port": 9510, "pid": 456, "role": "control"})
                self.answers(version=version, pid=456, appDir=str(app), startedAt="replacement")
                vars(self).update(became)
                raise RuntimeError("private")
            self.assertEqual(self.processes, [], "the data has to be free before the old release starts")
            self.stopped = False
            self.answers(version=version, pid=789, appDir=str(app), startedAt="again")
            return {"pid": 789}

        def command(line, **_):
            self.assertEqual(line[:4], ["taskkill", "/F", "/T", "/PID"])
            self.processes, self.stopped = [row for row in self.processes if str(row["pid"]) != line[4]], True
        self.start.side_effect, self.commands.side_effect = start, command

    def test_a_replacement_that_crashed_leaves_a_lock_and_the_old_version_starts_again(self):
        self.replacement()
        self.assertEqual(self.activate(), {"port": 9510, "state": "failed", "version": "1.0.0", "reason": "2.0.0 failed; 1.0.0 runs again"})
        self.assertEqual([call.args[0] for call in self.start.call_args_list], [self.new, self.old])

    def test_a_replacement_that_hangs_in_its_start_is_ended_and_nothing_else_is(self):
        script = f'C:\\Windows\\system32\\cmd.exe /d /c {self.root / "launch.cmd"}'
        self.replacement(processes=[{"pid": 4000, "image": "C:\\Windows\\system32\\cmd.exe", "command": script}])
        self.assertEqual(self.activate()["reason"], "2.0.0 failed; 1.0.0 runs again")
        self.replacement(processes=[{"pid": 4001, "image": "C:\\Windows\\notepad.exe", "command": f'notepad.exe {self.root / "launch.cmd"}'}])
        self.commands.reset_mock()
        self.answers(version="1.0.0", pid=123, startedAt="start", appDir=str(self.old))
        self.write(self.profile / auto.upgrade.DATA_LOCK, {"port": 9510, "pid": 123, "role": "control"})
        self.activate()
        self.commands.assert_not_called()

    def test_a_replacement_that_answers_but_never_gets_ready_is_ended(self):
        self.replacement(stopped=False, ready=503)
        self.gone.side_effect = lambda pid: pid != 456 or self.stopped
        self.assertEqual(self.activate()["reason"], "2.0.0 failed; 1.0.0 runs again")
        self.assertEqual(len(self.quits), 1, "only the old one was asked")

    def slowly(self, seconds, data=10 ** 9):
        """The old process ends, and lets go of its data, this long after it was asked, on a clock that only waiting moves."""
        clock = [0.0]
        self.mocked(auto.time, "monotonic", side_effect=lambda: clock[0])
        self.mocked(auto.time, "sleep", side_effect=lambda step: clock.__setitem__(0, clock[0] + step))

        def gone(pid):
            ended = bool(self.quits) and clock[0] >= seconds
            if self.quits and not ended and clock[0] < data:
                (self.profile / auto.upgrade.DATA_LOCK).touch()
            else:
                (self.profile / auto.upgrade.DATA_LOCK).unlink(missing_ok=True)
            return ended
        self.gone.side_effect = gone
        return clock

    def test_an_instance_that_closes_slowly_is_waited_for_because_nobody_else_starts_it(self):
        clock = self.slowly(900)
        self.assertEqual(self.activate()["state"], "updated")
        self.assertGreaterEqual(clock[0], 900)

    def test_one_that_closed_its_data_and_hangs_in_its_exit_does_not_hold_the_update_up(self):
        clock = self.slowly(10 ** 6, data=20)
        self.assertEqual(self.activate()["state"], "updated")
        self.assertLess(clock[0], 70)

    def test_an_answer_that_was_lost_does_not_leave_the_instance_down(self):
        self.answer = (0, {})
        self.assertEqual(self.activate()["state"], "updated")
        self.start.assert_called_once()

    def test_a_request_to_close_that_never_arrived_waits_for_another_pass(self):
        self.slowly(10 ** 6)
        self.answer, self.quit_status = (0, {}), 0
        self.assertEqual(self.activate()["state"], "waiting")
        self.start.assert_not_called()

    def test_a_backup_that_does_not_fit_stops_nothing_and_needs_no_retry(self):
        (self.data / "settings.json").write_bytes(b"x" * 3 * 1024 ** 2)
        (self.profile / "Cache").mkdir()
        (self.profile / "Cache/data").write_bytes(b"x" * 1024 ** 2)
        with patch.object(auto.upgrade.shutil, "disk_usage", return_value=SimpleNamespace(free=2 * 1024 ** 2)):
            self.assertEqual(self.activate(), {"port": 9510, "state": "blocked", "reason": "The backup needs 3 MB of disk space, and 2 MB are free"})
        self.trial.assert_not_called()
        self.assertFalse(self.quits)

    def test_a_disk_that_fills_up_during_the_backup_does_not_leave_the_instance_down(self):
        def full(*_, **__):
            if any((self.root / "backups").glob("*/*")):
                raise OSError(28, "No space left on device")
            return named(*_, **__)

        def copy(data, backup):
            backup.mkdir(parents=True)
            (backup / "half").touch()
            full()
        files = auto.rollout._files.tempfile
        named = files.NamedTemporaryFile
        config = (self.root / "config.json").read_bytes()
        with patch.object(auto.upgrade, "copy_data", copy), patch.object(files, "NamedTemporaryFile", full):
            self.assertEqual(self.activate()["state"], "failed")
        self.start.assert_called_once_with(self.old, self.root / "config.json", "1.0.0")
        self.assertEqual((self.root / "config.json").read_bytes(), config)
        self.assertEqual(list((self.root / "backups").iterdir()), [], "half a backup is none")

    def test_the_result_says_what_runs_now(self):
        self.trial.side_effect = RuntimeError("private")
        self.assertEqual(self.activate()["reason"], "2.0.0 failed its trial; 1.0.0 was not stopped")
        self.trial.side_effect = None
        self.start.side_effect = RuntimeError("private")
        self.assertRegex(self.activate()["reason"], "nothing runs on this port now.*launch.cmd")
