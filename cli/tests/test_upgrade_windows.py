"""In-place upgrades of one Windows instance (#131): what moves, what must survive, and what happens when it fails."""
from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"


def load():
    spec = importlib.util.spec_from_file_location("upgrade_windows", SCRIPTS / "upgrade_windows.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


up = load()


def setUpModule():
    # Rehearsal calls the firewall before reaching even a fake launcher (#431).
    firewall = patch.object(up.windows_firewall, "prepare_if_windows", return_value=None)
    firewall.start()
    unittest.addModuleCleanup(firewall.stop)


class Pure(unittest.TestCase):
    def test_relative_paths_become_absolute_and_follow_the_data_folder(self):
        base = Path(tempfile.gettempdir()).resolve() / "release"
        config = up.absolute({"settingsFile": "./data/electron-settings.json", "server": {"port": 1}}, base)
        self.assertEqual(Path(config["browser"]["userDataDir"]), base / "data/electron-profile")
        self.assertEqual(Path(config["taskDirectory"]), base / "data/tasks")
        moved = up.repoint(config, base / "data", base.parent / "instance")
        self.assertEqual(Path(moved["browser"]["userDataDir"]), base.parent / "instance/electron-profile")
        self.assertEqual(Path(moved["settingsFile"]), base.parent / "instance/electron-settings.json")
        self.assertEqual(moved["server"], {"port": 1})

    def test_the_backup_copies_paths_longer_than_windows_allows_by_default(self):
        with tempfile.TemporaryDirectory() as root:
            data, backup = Path(root) / "data", Path(root) / "instances" / "9564" / "backups" / "0.28.1-20261222-135809"
            deep = data / "Service Worker" / "CacheStorage" / ("a" * 90) / ("b" * 90) / ("c" * 90)
            Path(up.extended(deep)).mkdir(parents=True)
            Path(up.extended(deep / "index-dir")).write_text("kept")
            Path(up.extended(data / "Cache")).mkdir()
            up.copy_data(data, backup)
            copied = backup / deep.relative_to(data) / "index-dir"
            self.assertGreater(len(str(copied)), 260)
            self.assertEqual(Path(up.extended(copied)).read_text(), "kept")
            self.assertFalse((backup / "Cache").exists())
            shutil.rmtree(up.extended(data))
            shutil.rmtree(up.extended(backup))

    def test_a_config_that_already_names_its_folders_is_left_alone(self):
        own = Path(tempfile.gettempdir()).resolve() / "owner"
        given = {"settingsFile": str(own / "s.json"), "browser": {"userDataDir": str(own / "p")}, "audit": {"directory": str(own / "a")}, "taskDirectory": str(own / "t")}
        self.assertEqual(up.absolute(given, Path("C:/elsewhere")), given)

    def test_missing_names_lost_schedules_profiles_and_refused_identities(self):
        before = {"schedules": [("1", "daily", True, "2999-01-01T00:00:00.000Z"), ("2", "due", True, "2020-01-01T00:00:00.000Z")], "profiles": ["a", "default"], "refused": []}
        same = {**before, "schedules": [before["schedules"][0], ("2", "due", True, "2020-01-02T00:00:00.000Z")]}
        self.assertEqual(up.missing(before, same), [], "a run that fell due during the restart is not a loss")
        self.assertEqual(up.missing(before, {"schedules": [("1", "daily", False, "2999-01-01T00:00:00.000Z")], "profiles": ["default"], "refused": ["default"]}),
                         ["schedule 'daily'", "schedule 'due'", "profile 'a'", "a usable identity for profile 'default'"])

    def test_a_paused_schedule_has_no_next_run_and_is_kept_paused(self):
        def reading(*items):
            answers = {"/api/schedules": (200, {"items": list(items)}), "/api/settings": (200, {"profiles": []}), "/api/secrets": (404, {})}
            with patch.object(up, "call", lambda port, method, path: answers[path]):
                return up.snapshot(7)
        daily = {"id": "b", "name": "daily", "enabled": True, "nextAt": "2999-01-01T00:00:00.000Z"}
        before = reading(daily, {"id": "a", "name": "paused", "enabled": False})
        self.assertEqual(before["schedules"][0], ("a", "paused", False, None))
        self.assertEqual(up.missing(before, reading({"id": "a", "name": "paused", "enabled": False, "nextAt": None}, daily)), [])
        self.assertEqual(up.missing(before, reading(daily)), ["schedule 'paused'"])
        self.assertEqual(up.missing(before, reading(daily, {**daily, "id": "a", "name": "paused"})), ["schedule 'paused'"], "one that comes back switched on is not the same")


    def test_process_lookup_reads_localised_output(self):
        answers = {1: "信息: 没有运行的任务匹配指定标准。".encode("gbk"), 2: b'"electron.exe","2","Console","1","9 K"'}
        with patch.object(up.subprocess, "run", lambda cmd, **_: SimpleNamespace(stdout=answers[int(cmd[2].split()[-1])])):
            self.assertTrue(up.process_gone(1))
            self.assertFalse(up.process_gone(2))


    def test_a_computer_that_slept_takes_no_time_from_a_start(self):
        clock, looks = [0.0], []

        def sleep(seconds):
            clock[0] += 8 * 3600 if len(looks) == 1 else seconds
        with patch.object(up.time, "monotonic", lambda: clock[0]), patch.object(up.time, "sleep", sleep):
            self.assertTrue(up.wait_for(lambda: looks.append(1) or len(looks) > 20, 90, "not ready"))
            looks.clear()
            with self.assertRaisesRegex(RuntimeError, "not ready"):
                up.wait_for(lambda: looks.append(1), 90, "not ready")
        self.assertGreater(len(looks), 100, "and the wait still ends")


class Identity(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.profile, self.tasks = self.root / "profile", self.root / "tasks"
        self.profile.mkdir()
        self.tasks.mkdir()
        self.config = {"browser": {"userDataDir": str(self.profile)}, "taskDirectory": str(self.tasks)}

    def marker(self):
        path = self.profile / "waymark-instance.json"
        return json.loads(path.read_text())["id"] if path.exists() else None

    def test_the_store_in_use_names_the_instance(self):
        scope = hashlib.sha256(str(self.profile).encode()).hexdigest()[:24]
        for name in (scope, "f" * 24):
            (self.tasks / f"schedules-{name}.sqlite").touch()
        up.keep_identity(self.config)
        self.assertEqual(self.marker(), scope)

    def test_a_single_store_made_under_another_path_is_kept(self):
        (self.tasks / ("schedules-" + "a" * 24 + ".sqlite")).touch()
        up.keep_identity(self.config)
        self.assertEqual(self.marker(), "a" * 24)

    def test_ambiguous_stores_stop_the_upgrade_and_no_store_needs_no_marker(self):
        up.keep_identity(self.config)
        self.assertIsNone(self.marker())
        for name in ("a", "b"):
            (self.tasks / ("schedules-" + name * 24 + ".sqlite")).touch()
        with self.assertRaisesRegex(RuntimeError, "cannot tell"):
            up.keep_identity(self.config)


class Instance7:
    """An old release that runs on port 7 with its data in its own folder, and a new one beside it."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve() / ".waymark"
        self.old, self.new = self.home / "releases/old", self.home / "releases/new"
        (self.old / "data/tasks").mkdir(parents=True)
        (self.old / "data/profile").mkdir()
        (self.old / "data/profile/Cookies").write_text("signed in")
        (self.new / "dist").mkdir(parents=True)
        (self.new / "dist/index.js").touch()
        (self.new / "node_modules").mkdir()
        (self.new / "package.json").write_text('{"version": "2.0.0"}')
        (self.old / "rollout.json").write_text(json.dumps({"settingsFile": "./data/settings.json", "server": {"port": 7}}))
        self.started, self.state = [], {"schedules": [("1", "daily", True, "2999-01-01T00:00:00.000Z")], "profiles": ["default"], "refused": []}
        self.blockers = []

    def call(self, port, method, path, body=None, timeout=0):
        if path == "/health":
            return 200, {"ok": True, "appDir": str(self.old), "pid": 0, "version": "1.0.0"}
        if path == "/api/restart":
            return 200, {"canQuit": True, "blockers": self.blockers}
        return 200, {"mode": "server"}


class Failure(Instance7, unittest.TestCase):
    """The steps around a failed start, with the processes replaced: data back, config back, old release running."""

    def run_upgrade(self, after):
        upgrade = up.Upgrade(7, self.new, home=self.home)
        states = iter([self.state, after])
        with patch.object(up, "call", self.call), patch.object(up, "snapshot", lambda port: next(states)), \
                patch.object(upgrade, "rehearse", lambda: None), patch.object(upgrade, "close", lambda: None), \
                patch.object(upgrade, "start", lambda app, config, version: self.started.append((app.name, version)) or {"pid": 1}):
            return upgrade.apply()

    def test_registered_headless_project_follows_the_update_by_port(self):
        from waymark_browser import app, cli, service
        (self.old / "dist").mkdir()
        (self.old / "dist/index.js").touch()
        data = self.home / "project"
        with patch.dict(os.environ, WAYMARK_HOME=str(self.home)), patch.object(service, "IS_WINDOWS", True), \
                patch.object(app, "find_app_dir", return_value=self.old), patch.object(app, "start", return_value=0), \
                patch("waymark_browser.project_instances.available"):
            self.assertEqual(cli.main(["start", "--port", "7", "--new", "--headless", "--data", str(data)]), 0)
            upgrade = up.Upgrade(7, self.new, describe=lambda pid: {}, environment=lambda pid: {}, launcher=lambda *a, **kw: "ok")
            with patch.object(up, "call", self.call):
                plan = upgrade.plan()
            self.assertEqual((plan["mode"], plan["moves"]), ("server", None))
            self.assertTrue(upgrade.config["browser"]["headless"])
            self.assertEqual(Path(upgrade.config["browser"]["userDataDir"]).parent, data)
            with patch.object(up, "wait_for", return_value={"pid": 1}):
                upgrade.start(self.new, upgrade.source, "2.0.0")
            script = service.launch_script(7).read_text(encoding="utf-8")
            self.assertIn(str(self.new / "dist/index.js"), script)
            self.assertNotIn(str(self.old), script)

    def test_nobody_else_starts_it_while_it_is_closed(self):
        from waymark_browser import run_files
        lock, taken = run_files.Lock(self.home / "instances/7" / up.rollout._files.SWITCHING), []

        class Started(list):
            def append(started, release):
                taken.append(lock.take())
        self.started = Started()
        self.run_upgrade(self.state)
        self.assertEqual(taken, [False])
        self.assertTrue(lock.take(), "and it is free afterwards")
        lock.free()

    def test_success_moves_the_data_out_of_the_release_and_keeps_a_backup(self):
        result = self.run_upgrade(self.state)
        instance = self.home / "instances/7"
        self.assertEqual((instance / "data/profile/Cookies").read_text(), "signed in")
        self.assertFalse((self.old / "data").exists(), "removing the old release can no longer remove sign-ins")
        self.assertEqual((Path(result["backup"]) / "profile/Cookies").read_text(), "signed in")
        self.assertEqual(Path(json.loads((instance / "config.json").read_text())["browser"]["userDataDir"]), instance / "data/profile")
        self.assertEqual(self.started, [("new", "2.0.0")])

    def test_site_packs_beside_the_program_go_along_unless_the_release_brings_its_own(self):
        """#491: a public release over a build with packs of one's own took them away without a word."""
        (self.old / "site-packs").mkdir()
        (self.old / "site-packs/ours.json").write_text("{}")
        tried = []
        with patch.object(up.Upgrade, "rehearse", lambda upgrade: tried.append([file.name for file in (self.new / "site-packs").iterdir()])):
            upgrade = up.Upgrade(7, self.new, home=self.home)
            states = iter([self.state, self.state])
            with patch.object(up, "call", self.call), patch.object(up, "snapshot", lambda port: next(states)), \
                    patch.object(upgrade, "close", lambda: None), patch.object(upgrade, "start", lambda *_: {"pid": 1}):
                upgrade.apply()
        self.assertEqual(tried, [["ours.json"]], "they are there when the release is tried")
        self.assertEqual([item.name for item in self.new.iterdir() if item.name.startswith(".")], [])
        (self.new / "site-packs/ours.json").rename(self.new / "site-packs/newer.json")
        up.keep_packs(self.old, self.new)
        self.assertEqual([file.name for file in (self.new / "site-packs").iterdir()], ["newer.json"])

    def close(self, *, clean=True, gone_after=None, lock_goes=True):
        """What is asked of Windows when the old process stays: `gone_after` seconds it goes by itself, never when None."""
        upgrade, clock, asked = up.Upgrade(7, self.new, home=self.home), [0.0], []
        upgrade.pid, upgrade.clean, upgrade.desktop, upgrade.config = 42, clean, True, {"browser": {"userDataDir": str(self.old / "data/profile")}}
        upgrade.lock_file().touch()
        ended = lambda: any("/F" in line for line in asked) or gone_after is not None and clock[0] >= gone_after

        def sleep(seconds):
            clock[0] += seconds
            if lock_goes and clock[0] > 5:
                upgrade.lock_file().unlink(missing_ok=True)
        with patch.object(up, "call", lambda port, method, path, *a, **k: (0, {}) if path == "/health" else (200, {"ok": True})), patch.object(up, "process_gone", lambda pid: ended()), \
                patch.object(up.time, "monotonic", lambda: clock[0]), patch.object(up.time, "sleep", sleep), patch.object(up.subprocess, "run", lambda line, **_: asked.append(line)):
            upgrade.close()
        return asked, upgrade.hung, clock[0]

    def test_a_process_that_closed_its_data_and_hangs_in_its_exit_does_not_stop_the_upgrade(self):
        self.assertEqual(self.close(gone_after=8)[:2], ([], False), "one that ends by itself is left alone")
        asked, hung, seconds = self.close()
        self.assertEqual((asked, hung), ([["taskkill", "/F", "/PID", "42"]], True), "without /T: a browser that was left open does not end with it")
        self.assertLess(seconds, 65)
        asked, _, seconds = self.close(lock_goes=False)
        self.assertEqual(len(asked), 1)
        self.assertGreater(seconds, 110, "one that still holds its data gets longer")
        self.assertEqual(self.close(gone_after=90, lock_goes=False)[:2], ([], False))

    def record(self):
        file = self.home / "install.json"
        if not file.exists():
            up.rollout.write(file, {"port": 7, "app_dir": str(self.old)})
        return Path(json.loads(file.read_text())["app_dir"]).name

    def test_what_starts_a_waymark_goes_along(self):
        self.assertEqual(self.record(), "old")
        with patch.object(up.start_record, "command_line", return_value={"from": "1.0.0", "to": "2.0.0"}):
            result = self.run_upgrade(self.state)
        self.assertEqual((result["starts"]["to"], result["commandLine"]["to"], self.record()), ("2.0.0", "2.0.0", "new"))

    def test_what_starts_a_waymark_stays_when_the_upgrade_fails(self):
        self.record()
        with patch.object(up.start_record, "command_line", side_effect=AssertionError("too early")), self.assertRaisesRegex(RuntimeError, "1.0.0 is running again"):
            self.run_upgrade({**self.state, "schedules": []})
        self.assertEqual(self.record(), "old")

    def test_a_lost_schedule_puts_everything_back(self):
        with self.assertRaisesRegex(RuntimeError, "1.0.0 is running again.*daily"):
            self.run_upgrade({**self.state, "schedules": []})
        self.assertEqual((self.old / "data/profile/Cookies").read_text(), "signed in")
        self.assertFalse((self.home / "instances/7/data").exists())
        self.assertFalse((self.home / "instances/7/config.json").exists())
        self.assertEqual(self.started, [("new", "2.0.0"), ("old", "1.0.0")])

    def counted(self, cookies, scripts=2, files=1):
        return {"items": [
            {"id": "cookies", "title": "Cookies", "keep": "must", "files": files, "counts": {"cookies": cookies}, "profiles": {"default": {"cookies": 5}, "shop": {"cookies": cookies - 5}}},
            {"id": "scripts", "title": "Saved step sequences", "keep": "must", "files": 1, "counts": {"scripts": scripts}},
            {"id": "tasks", "title": "Task history", "keep": "history", "files": 9, "counts": {"tasks": 9}}]}

    def test_what_the_new_release_counts_less_of_is_a_loss(self):
        before = self.counted(12)
        self.assertEqual(up.less(before, self.counted(12)), [])
        self.assertEqual(up.less(before, self.counted(9, 1)), ["Cookies of shop: cookies 7 -> 4", "Saved step sequences: scripts 2 -> 1"])
        self.assertEqual(up.less(before, self.counted(12, None)), [], "could not be read")
        self.assertIn("Cookies: gone", up.less(before, self.counted(12, files=0)))
        history = self.counted(12)
        history["items"][2]["counts"]["tasks"] = 0
        self.assertEqual(up.less(before, history), [], "history ages out")

    def test_lost_cookies_put_the_old_release_and_the_old_form_back(self):
        asked, before = [], {**self.counted(12), "lastCopy": "earlier"}

        def state(action, config, *more):
            asked.append((action, *more))
            return before
        original = self.call
        self.call = lambda port, method, path, *rest, **more: (200, {"atStart": self.counted(9)}) if path == "/api/state" else original(port, method, path)
        with patch.object(up.Upgrade, "state", lambda upgrade, *given: state(*given)), self.assertRaisesRegex(RuntimeError, "1.0.0 is running again.*Cookies of shop: cookies 7 -> 4"):
            self.run_upgrade(self.state)
        self.assertEqual(asked, [("count",), ("undo", "earlier")])
        self.assertEqual(self.started, [("new", "2.0.0"), ("old", "1.0.0")])

    def test_what_could_not_be_undone_is_said_with_the_reason_for_both(self):
        self.addCleanup(patch.stopall)
        patch.object(up.Upgrade, "restore", side_effect=RuntimeError("no way back")).start()
        with self.assertRaisesRegex(RuntimeError, "(?s)daily.*Going back to 1.0.0 failed too: no way back.*backups"):
            self.run_upgrade({**self.state, "schedules": []})

    def test_a_backup_that_does_not_fit_is_found_before_anything_stops(self):
        with patch.object(up.shutil, "disk_usage", return_value=SimpleNamespace(free=5)), self.assertRaisesRegex(RuntimeError, "The backup needs.*1.0.0 keeps running"):
            self.run_upgrade(self.state)
        self.assertEqual(self.started, [])
        self.assertFalse((self.home / "instances").exists())

    def test_an_older_release_is_refused_unless_asked_for(self):
        (self.new / "package.json").write_text('{"version": "0.9.0"}')
        with self.assertRaisesRegex(SystemExit, "Refusing to downgrade Waymark 1.0.0 to 0.9.0"):
            self.run_upgrade(self.state)
        self.assertEqual(self.started, [])
        self.assertFalse((self.home / "instances").exists())
        with patch.object(up, "call", self.call), patch.object(up, "snapshot", lambda port: self.state):
            self.assertEqual(up.Upgrade(7, self.new, home=self.home, allow_downgrade=True).plan()["to"], "0.9.0")

    def test_work_in_progress_stops_it_before_anything_changes(self):
        self.blockers = [{"kind": "unsaved_input", "count": 1}]
        with self.assertRaisesRegex(RuntimeError, "Work in progress"):
            self.run_upgrade(self.state)
        self.assertEqual(self.started, [])
        self.assertFalse((self.home / "instances").exists())


class Environment(Instance7, unittest.TestCase):
    """Settings the instance had only as variables of its process (#208)."""

    OWN = {"WAYMARK_KEY_BACKEND": "file", "AGENT_BROWSER_PYTHON": "C:/py/python.exe", "WAYMARK_ELECTRON_ARGS": "--a --b", "WAYMARK_PORT": "7", "WAYMARK_LOG_FILE": "x", "HTTPS_PROXY": "http://127.0.0.1:7890"}

    def upgrade(self, before, after=None, *, secrets=None, desktop=False):
        """The real start(), with the process replaced: what it was launched with is what `after` changes."""
        original, launched = self.call, []

        def call(port, method, path, *rest, **more):
            if path == "/health" and launched:
                env, app = launched[-1]
                return 200, {"ok": True, "appDir": str(app), "pid": len(launched), "version": "2.0.0" if app == self.new else "1.0.0"}
            if path == "/api/secrets":
                return (200, secrets) if secrets else (404, {})
            if path == "/api/settings":
                return 200, {"mode": "desktop" if desktop else "server"}
            return original(port, method, path)

        def environment(pid):
            if pid == 0:
                return before
            env, _app = launched[pid - 1]
            config = json.loads(Path(env["WAYMARK_CONFIG"]).read_text())
            adopted = {f"WAYMARK_{name}": value for name, value in config.get("environment", {}).items()} if _app == self.new else {}
            return (after or (lambda found: found))({**adopted, **env})
        (self.new / "dist/core").mkdir()
        (self.new / "dist/core/instanceEnvironment.js").touch()
        job = up.Upgrade(7, self.new, home=self.home, describe=lambda pid: {}, environment=environment,
                         launcher=lambda script, app, env, **_: launched.append((env, app)) or "test")
        caller = {"WAYMARK_KEY_BACKEND": "os-dpapi", "WAYMARK_SAFETY_MODE": "off", "HTTPS_PROXY": "http://caller:1", "HTTP_PROXY": "http://caller:1", "PATH": os.environ["PATH"]}
        with patch.object(up, "call", call), patch.object(up, "snapshot", lambda port: self.state), patch.object(job, "rehearse", lambda: None), \
                patch.object(job, "close", lambda: None), patch.object(up, "process_gone", lambda pid: True), patch.object(up.windows_firewall, "prepare_if_windows", lambda *_: None), patch.dict(os.environ, caller):
            try:
                return job.apply(), launched
            except RuntimeError as error:
                return error, launched

    def test_they_move_into_the_config_and_the_callers_stay_out(self):
        result, launched = self.upgrade(self.OWN, desktop=True)
        self.assertEqual(result["environment"], ["ELECTRON_ARGS", "KEY_BACKEND", "PYTHON"])
        self.assertEqual(json.loads((self.home / "instances/7/config.json").read_text())["environment"], {"KEY_BACKEND": "file", "PYTHON": "C:/py/python.exe", "ELECTRON_ARGS": "--a --b"})
        env, _ = launched[0]
        self.assertEqual({key for key in env if key.startswith("WAYMARK_")}, {"WAYMARK_CONFIG", "WAYMARK_PORT", "WAYMARK_INPROCESS", "WAYMARK_ROLLOUT_BACKGROUND"})
        self.assertEqual((env["HTTPS_PROXY"], env.get("HTTP_PROXY")), ("http://127.0.0.1:7890", None), "the exit of the instance, not of the shell")
        script = (self.home / "instances/7/launch.cmd").read_text()
        self.assertIn('electron.exe" "--a" "--b" "', script)
        self.assertIn('set "HTTPS_PROXY=http://127.0.0.1:7890"', script)

    def test_a_setting_that_did_not_arrive_brings_the_old_release_back_with_it(self):
        def without(found):
            return {key: value for key, value in found.items() if key != "WAYMARK_KEY_BACKEND"}
        error, launched = self.upgrade(self.OWN, without)
        self.assertRegex(str(error), "1.0.0 is running again.*the setting WAYMARK_KEY_BACKEND")
        self.assertEqual([app.name for _, app in launched], ["new", "old"])
        self.assertEqual(launched[1][0]["WAYMARK_KEY_BACKEND"], "file", "a release that does not read them from its config gets them as before")
        self.assertIn('set "WAYMARK_KEY_BACKEND=file"', (self.home / "instances/7/launch.cmd").read_text())
        self.assertFalse((self.home / "instances/7/config.json").exists())

    def test_another_exit_is_a_loss(self):
        error, _ = self.upgrade(self.OWN, lambda found: {**found, "HTTPS_PROXY": "http://other:1"})
        self.assertRegex(str(error), "the exit set by HTTPS_PROXY")

    def test_a_process_that_cannot_be_read_is_said_and_its_key_store_kept(self):
        result, _ = self.upgrade(None, secrets={"state": "ready", "backend": "file"})
        self.assertRegex(result["environment"], "cannot be read; known: KEY_BACKEND")
        self.assertEqual(json.loads((self.home / "instances/7/config.json").read_text())["environment"], {"KEY_BACKEND": "file"})

    def test_stored_secrets_that_no_longer_open_are_a_loss(self):
        ready = {**self.state, "secrets": {"state": "ready", "backend": "file"}}
        self.assertEqual(up.missing(ready, ready), [])
        self.assertRegex(up.missing(ready, {**self.state, "secrets": {"state": "unavailable", "backend": "file"}})[0], "stored secrets")
        self.assertRegex(up.missing(ready, {**self.state, "secrets": {"state": "ready", "backend": "os-dpapi"}})[0], "file -> os-dpapi")
        self.assertEqual(up.missing(ready, {**self.state, "secrets": None}), [], "a release that does not say")

    @unittest.skipUnless(os.name == "nt", "Windows")
    def test_the_environment_of_a_real_process(self):
        child = subprocess.Popen([sys.executable, "-c", "import os; os.environ['WAYMARK_LATE'] = '2'; print('up', flush=True); input()"],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={**os.environ, "WAYMARK_KEY_BACKEND": "文件=1"})
        try:
            child.stdout.readline()
            found = up.windows_process.environment(child.pid)
        finally:
            child.communicate(b"\n", timeout=30)
        self.assertEqual((found["WAYMARK_KEY_BACKEND"], found["WAYMARK_LATE"]), ("文件=1", "2"))
        self.assertIsNone(up.windows_process.environment(4), "the system's own")


class Handover(Instance7, unittest.TestCase):
    """Browsers that stay open over an upgrade (#142): which ones, how that is asked for, and what is said afterwards."""

    def setUp(self):
        super().setUp()
        # An instance that was upgraded before: its data no longer lies in a release.
        self.data = self.home / "instances/7/data"
        self.data.parent.mkdir(parents=True)
        (self.old / "data").rename(self.data)
        up.rollout.write(self.home / "instances/7/config.json", {"server": {"port": 7}, "settingsFile": str(self.data / "settings.json"), "taskDirectory": str(self.data / "tasks"),
                         "browser": {"userDataDir": str(self.data / "profile")}, "audit": {"directory": str(self.data / "audit")}})
        keeper = self.new / "dist/browser/engine/handover/keeperEntry.js"
        keeper.parent.mkdir(parents=True)
        keeper.touch()
        self.running = [{"profile": "default", "engine": "chromium", "pages": [1, 4]}, {"profile": "shop", "engine": "chrome", "pages": [2], "reason": "its proxy runs inside Waymark and stops with it"}]
        self.last = [{"profile": "default", "engine": "chromium", "result": "handed_over", "tabs": 2}, {"profile": "shop", "engine": "chrome", "result": "restarted", "reason": "its proxy runs inside Waymark and stops with it"}]
        self.blockers, self.asked = [{"kind": "unsaved_input", "count": 1, "pages": [1]}], []

    def call(self, port, method, path, body=None, timeout=0):
        if path == "/api/restart":
            return 200, {"canQuit": True, "blockers": self.blockers, "handover": {"profiles": self.running, "blockers": [], "last": {"browsers": self.last}}}
        if path == "/api/restart/quit":
            self.asked.append(body)
            return 200, {"ok": True}
        if path == "/health":
            return 200, {"ok": True, "appDir": str(self.old), "pid": 5, "version": "1.0.0"}
        return super().call(port, method, path, body, timeout)

    def run_upgrade(self, after):
        with patch.object(up, "process_gone", lambda pid: True), patch.object(up, "wait_for", lambda check, *rest: True), patch.object(up.Upgrade, "close", lambda upgrade: upgrade.ask_to_close(upgrade.force)):
            upgrade = up.Upgrade(7, self.new, home=self.home)
            states = iter([self.state, after])
            with patch.object(up, "call", self.call), patch.object(up, "snapshot", lambda port: next(states)), patch.object(upgrade, "rehearse", lambda: None), \
                    patch.object(upgrade, "start", lambda app, config, version: self.started.append((app.name, version)) or {"pid": 1}):
                return upgrade.apply()

    def test_the_result_names_each_browser_and_why_one_restarted(self):
        result = self.run_upgrade(self.state)
        self.assertEqual(result["browsers"], self.last)
        self.assertEqual(self.asked, [{"force": False, "returns": True, "handover": True, "seconds": up.HANDOVER_SECONDS}], "typed text in a tab that stays open is no reason to wait")

    def test_a_failed_upgrade_leaves_the_browsers_to_the_old_release(self):
        with self.assertRaisesRegex(RuntimeError, "1.0.0 is running again(.|\\n)*handed_over"):
            self.run_upgrade({**self.state, "schedules": []})
        self.assertEqual(self.asked[1:], [{"force": True, "returns": True, "handover": True, "seconds": up.HANDOVER_SECONDS}], "the new release is asked, not killed: killing it would end the browsers")
        self.assertEqual(self.started, [("new", "2.0.0"), ("old", "1.0.0")])

    def test_a_release_that_cannot_take_over_gets_an_ordinary_restart_with_the_reason(self):
        self.blockers = []
        for keep, reason in ((False, "2.0.0 cannot take a running browser over"), (None, "1.0.0 cannot leave its browsers open")):
            if keep is None:
                self.running = None
            else:
                shutil.rmtree(self.new / "dist/browser")
            with patch.object(up, "call", self.call):
                upgrade = up.Upgrade(7, self.new, home=self.home)
                plan = upgrade.plan()
                self.assertEqual(plan["browsers"][0]["reason"], reason)
                self.assertFalse(upgrade.handover)
                upgrade.ask_to_close(False)
        self.assertEqual(self.asked, [{"force": False, "returns": True}] * 2)

    def test_unsaved_text_still_stops_a_restart_that_would_lose_it(self):
        shutil.rmtree(self.new / "dist/browser")
        with self.assertRaisesRegex(RuntimeError, "unsaved_input"):
            self.run_upgrade(self.state)

    def test_the_backup_leaves_out_the_records_and_what_an_open_browser_holds(self):
        profile = self.data / "profile"
        (profile / up.BROWSER_RECORD).write_text("one-time token")
        (self.data / "settings.json").write_text("{}")
        copy, held = shutil.copy2, {str(profile / "Cookies")}

        def locked(source, target, **more):
            if str(source).removeprefix("\\\\?\\") in held:  # Windows: the long form of a path
                raise PermissionError(13, "in use", str(source))
            return copy(source, target, **more)
        with patch.object(shutil.copytree, "__defaults__", tuple(locked if value is copy else value for value in shutil.copytree.__defaults__ or ())), \
                patch.object(shutil.copytree, "__kwdefaults__", {key: locked if value is copy else value for key, value in (shutil.copytree.__kwdefaults__ or {}).items()} or None):
            up.copy_data(self.data, self.home / "backup")
            self.assertEqual(sorted(path.name for path in (self.home / "backup").rglob("*") if path.is_file()), ["settings.json"])
            held.add(str(self.data / "settings.json"))
            with self.assertRaisesRegex(RuntimeError, "Cannot back up 1 files.*settings.json"):
                up.copy_data(self.data, self.home / "again")


class TheWindow(Instance7, unittest.TestCase):
    """#338: a release from before 0.39 always had its window on the desktop, and it leaves no word of it for the next one."""

    def upgrade(self, *, answer=404, mode="desktop", session=1, after=None):
        """What the new release finds when it starts, and what the Waymarks at 8 and 9 were told."""
        for name in ("8", "9", "not-a-port"):
            (self.home / "instances" / name).mkdir(parents=True)
        told, found, states = [], [], iter([self.state, after or self.state])

        def call(port, method, path, body=None, timeout=0):
            if path == "/api/window/yield":
                if port != 7:
                    told.append((port, body, len(self.started)))
                return (answer, {}) if port == 7 else (200, {"ok": True}) if port == 8 else (404, {})
            return (200, {"mode": mode}) if path == "/api/settings" else self.call(port, method, path, body, timeout)

        def start(app, config, version):
            word = Path(json.loads(config.read_text())["browser"]["userDataDir"]) / up.WINDOW_WORD if app == self.new else None
            found.append(json.loads(word.read_text()) if word and word.exists() else None)
            up.time.sleep(0.02)
            self.runs = up.time.time() * 1000
            self.started.append((app.name, version))
            return {"pid": 1}
        job = up.Upgrade(7, self.new, home=self.home, describe=lambda pid: {"session": session})
        with patch.object(up, "call", call), patch.object(up, "snapshot", lambda port: next(states)), patch.object(job, "rehearse", lambda: None), \
                patch.object(job, "close", lambda: None), patch.object(job, "start", start):
            try:
                job.apply()
            except RuntimeError as error:
                return error, told
        return found[0], told

    def test_it_is_there_afterwards_and_the_one_upgraded_before_gives_it_the_place(self):
        began = up.time.time() * 1000
        found, told = self.upgrade()
        self.assertEqual(found, {"closing": "hides", "minimized": False}, "the word lies where the new release looks, in the folder the data moved to")
        self.assertCountEqual([(port, body["port"], started) for port, body, started in told], [(8, 7, 1), (9, 7, 1)], "only once the new one runs: before that it may still go back")
        self.assertTrue(all(began - 1 <= body["at"] < self.runs - 10 for _, body, _ in told), "a Waymark that a person called during the restart is newer")

    def test_a_release_that_leaves_word_itself_is_believed(self):
        self.assertEqual(self.upgrade(answer=200), (None, []), "its window may be away, and then none comes")

    def test_what_nobody_could_see_does_not_come(self):
        for own in ({"mode": "server"}, {"session": 0}):
            with self.subTest(own):
                self.assertEqual(self.upgrade(**own), (None, []))
                self.doCleanups()
                self.setUp()

    def test_after_a_failed_upgrade_the_others_keep_their_place(self):
        error, told = self.upgrade(after={**self.state, "schedules": []})
        self.assertRegex(str(error), "1.0.0 is running again")
        self.assertEqual(told, [])


class OlderThan023(unittest.TestCase):
    """#168: 0.21 has no schedules API and does not say whether it is the desktop app."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve() / ".waymark"
        self.old, self.new = self.home / "releases/old", self.home / "releases/new"
        for app, version in ((self.old, "0.21.0"), (self.new, "0.29.0")):
            (app / "dist").mkdir(parents=True)
            (app / "dist/index.js").touch()
            (app / "node_modules").mkdir()
            (app / "package.json").write_text(json.dumps({"version": version}))
        (self.old / "data/electron-profile").mkdir(parents=True)
        self.configure("./data/electron-settings.json")
        self.running, self.started, self.schedules = "0.21.0", [], 404

    def configure(self, settings):
        (self.old / "rollout.json").write_text(json.dumps({"settingsFile": settings, "server": {"port": 7}}))

    def call(self, port, method, path, body=None, timeout=0):
        old = self.running == "0.21.0"
        if path == "/health":
            return 200, {"ok": True, "appDir": str(self.old if old else self.new), "pid": 5, "version": self.running}
        if path == "/api/status":
            return 200, {"busy": 0}
        if path == "/api/settings":
            return 200, {"profiles": [{"name": "default"}, {"name": "shop"}], **({} if old else {"mode": "desktop"})}
        if path == "/api/schedules":
            return (self.schedules, {"error": "no"}) if old else (200, {"items": []})
        return (404, {}) if old else (200, {})

    def upgrade(self, **options):
        upgrade = up.Upgrade(7, self.new, home=self.home, **options)

        def start(app, config, version):
            self.running = version
            self.started.append((version, upgrade.desktop))
            return {"pid": 6}
        for name, stand_in in (("rehearse", lambda: None), ("close", lambda: None), ("start", start)):
            patcher = patch.object(upgrade, name, stand_in)
            patcher.start()
            self.addCleanup(patcher.stop)
        return upgrade

    def test_a_desktop_without_a_schedules_api_is_upgraded_as_a_desktop(self):
        with patch.object(up, "call", self.call):
            result = self.upgrade().apply()
        self.assertEqual((result["mode"], result["schedules"], result["profiles"]), ("desktop", 0, 2))
        self.assertEqual(self.started, [("0.29.0", True)], "Electron starts it, not node dist/index.js")

    def test_other_answers_from_the_schedules_api_still_stop_the_upgrade(self):
        self.schedules = 500
        with patch.object(up, "call", self.call), self.assertRaisesRegex(RuntimeError, r"Cannot read schedules on 7 \(HTTP 500\)"):
            self.upgrade().apply()
        self.assertEqual(self.started, [])

    def test_the_process_decides_before_the_config_and_the_api_before_both(self):
        self.configure("./data/settings.json")
        electron = {"image": "electron.exe", "command": None}
        node = {"image": "node.exe", "command": r'"C:\node\node.exe" "C:\w\dist\index.js"'}
        launcher = {"image": "node.exe", "command": r"node C:\w\dist\app\launcher.js"}
        desktop, server = {"settingsFile": "data/electron-settings.json"}, {"settingsFile": r"C:\electron\data\settings.json"}
        with patch.object(up, "call", self.call):
            self.assertEqual(self.upgrade(describe=lambda pid: electron).plan()["mode"], "desktop")
            self.assertEqual(self.upgrade(describe=lambda pid: {}).plan()["mode"], "server")
        for reported, facts, config, expected in ((None, electron, server, True), (None, launcher, server, True), (None, node, desktop, False),
                                                  (None, {}, desktop, True), (None, {}, server, False), (None, {"image": "node.exe", "command": None}, desktop, True),
                                                  ("server", electron, desktop, False), ("desktop", node, server, True)):
            self.assertIs(up.runs_desktop(reported, facts, config), expected, (reported, facts, config))

    def test_a_process_windows_does_not_describe_is_unknown_not_an_error(self):
        describe = up.windows_process.describe
        answer = json.dumps({"image": "electron.exe", "command": "C:\\用户\\electron.exe"}, ensure_ascii=False).encode()
        answer = base64.b64encode(answer) + b"\r\n"
        self.assertEqual(describe(5, runner=lambda cmd, **_: SimpleNamespace(returncode=0, stdout=answer))["command"], "C:\\用户\\electron.exe")
        for reply in (SimpleNamespace(returncode=1, stdout=b""), SimpleNamespace(returncode=0, stdout=b"not json"), SimpleNamespace(returncode=0, stdout=b"")):
            self.assertEqual(describe(5, runner=lambda cmd, **_: reply), {})

        def absent(cmd, **_):
            raise FileNotFoundError(cmd[0])
        self.assertEqual(describe(5, runner=absent), {})


class ForAnotherUser(unittest.TestCase):
    """#169: an administrator in session 0 upgrades the desktop instance of someone signed in to Windows."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve() / ".waymark"
        self.new = self.home / "releases/new"
        self.new.mkdir(parents=True)
        self.seen, self.user, self.processes = [], r"PC\shop", []

    def rehearse(self, launcher, answers=True, **facts):
        upgrade = up.Upgrade(7, self.new, home=self.home, launcher=launcher, running=lambda: self.processes)
        upgrade.desktop, upgrade.version, upgrade.before = True, "0.29.0", "0.28.0"
        upgrade.account = self.user

        def call(port, method, path, body=None, timeout=0):
            if path == "/health":
                return (200, {"version": "0.29.0", "appDir": str(self.new), "pid": 9}) if answers else (0, {})
            return 200, {"canQuit": True}
        with patch.object(up, "call", call), patch.object(up.Upgrade, "close", lambda trial: None), patch.object(up, "wait_for", self.wait_for):
            upgrade.rehearse()

    @staticmethod
    def wait_for(check, seconds, message):
        result = check()
        up.require(result, message)
        return result

    def launcher(self, script, cwd, env, **options):
        folder = Path(script).parent
        self.seen.append((folder, folder.stat().st_mode & 0o777, options))
        return "scheduled_task_interactive"

    def test_the_rehearsal_folder_is_the_users_and_lets_others_in_as_its_parent_does(self):
        self.rehearse(self.launcher)
        folder, mode, options = self.seen[0]
        self.assertEqual(folder.parent, self.home, "not the administrator's temporary folder")
        beside = self.home / "beside"
        beside.mkdir()
        self.assertEqual(mode, beside.stat().st_mode & 0o777, "0o700 means owner only on Windows from Python 3.12.4")
        self.assertEqual(options, {"desktop": True, "user": self.user})
        self.assertFalse(folder.exists())

    def test_without_a_log_the_error_says_how_it_was_launched_and_what_came_back(self):
        with self.assertRaisesRegex(RuntimeError, r"0\.28\.0 keeps running.*\n.*scheduled_task_interactive, as PC\\shop"):
            self.rehearse(self.launcher, answers=False)

        def refused(*_, **__):
            raise RuntimeError("Task Scheduler did not start it")
        with self.assertRaisesRegex(RuntimeError, "0.29.0 does not start on this machine.*Task Scheduler did not start it"):
            self.rehearse(refused)
        self.assertEqual([path.name for path in self.home.iterdir()], ["releases"])

    def test_what_a_rehearsal_left_when_the_computer_went_off_is_removed_by_the_next(self):
        for name in ("rehearsal-7-0123abcd/data/profile", "rehearsal-71-0123abcd"):
            (self.home / name).mkdir(parents=True)
        self.rehearse(self.launcher)
        self.assertEqual(sorted(path.name for path in self.home.iterdir()), ["rehearsal-71-0123abcd", "releases"], "the other one belongs to another port")

    def test_a_trial_that_never_gets_ready_does_not_run_on(self):
        """Nobody would have ended it: a second Waymark on a port of its own, with its data folder deleted below it."""
        ended = []

        def launcher(script, cwd, env, **options):
            shell = "C:\\Windows\\System32\\cmd.exe"
            self.processes += [{"pid": 41, "image": shell, "command": f'cmd.exe /d /c "{script}"'}, {"pid": 42, "image": shell, "command": "cmd.exe /d /c other.cmd"},
                               {"pid": 43, "image": None, "command": None}]
            return "breakaway"
        with patch.object(up.subprocess, "run", lambda line, **_: ended.append(line)), patch.object(up, "process_gone", lambda pid: True), \
                self.assertRaisesRegex(RuntimeError, r"0\.28\.0 keeps running"):
            self.rehearse(launcher, answers=False)
        self.assertEqual(ended, [["taskkill", "/F", "/T", "/PID", "41"]])

    def test_with_a_log_the_error_ends_with_it(self):
        def launcher(script, cwd, env, **options):
            (Path(script).parent / "startup.log").write_text("Error: port in use")
            return "breakaway"
        with self.assertRaisesRegex(RuntimeError, "Error: port in use$"):
            self.rehearse(launcher, answers=False)
        self.assertEqual((self.home / "instances/7" / up.TRIAL_LOG).read_text(), "Error: port in use", "nobody reads an unattended one now")

    def test_an_instance_of_our_own_or_of_a_service_is_started_as_before(self):
        foreign = up.windows_process.foreign_owner
        self.assertEqual(foreign({"owner": r"PC\shop", "me": r"PC\admin", "session": 2}), r"PC\shop")
        self.assertIsNone(foreign({"owner": r"PC\Admin", "me": r"pc\admin", "session": 2}))
        self.assertIsNone(foreign({"owner": r"NT AUTHORITY\SYSTEM", "me": r"PC\admin", "session": 0}))
        self.assertIsNone(foreign({"owner": None, "me": r"PC\admin", "session": 2}))
        self.assertIsNone(foreign({}))
        self.user = None
        self.rehearse(self.launcher)
        self.assertEqual(self.seen[0][2], {"desktop": True})

    def test_the_plan_takes_the_user_from_the_running_process(self):
        old = self.home / "releases/old"
        for app, version in ((old, "0.28.0"), (self.new, "0.29.0")):
            (app / "dist").mkdir(parents=True)
            (app / "dist/index.js").touch()
            (app / "node_modules").mkdir()
            (app / "package.json").write_text(json.dumps({"version": version}))
        (old / "rollout.json").write_text(json.dumps({"settingsFile": "./data/electron-settings.json", "server": {"port": 7}}))

        def call(port, method, path, body=None, timeout=0):
            return 200, {"ok": True, "appDir": str(old), "pid": 5, "version": "0.28.0", "canQuit": True, "blockers": [], "mode": "desktop"}
        facts = {"image": "electron.exe", "command": None, "owner": self.user, "session": 2, "me": r"PC\admin"}
        with patch.object(up, "call", call):
            self.assertEqual(up.Upgrade(7, self.new, home=self.home, describe=lambda pid: facts).plan()["user"], self.user)
            self.assertNotIn("user", up.Upgrade(7, self.new, home=self.home, describe=lambda pid: {**facts, "me": self.user}).plan())
            for ours, its, account in ((True, False, self.user), (True, True, None), (False, False, None), (True, None, None), (None, None, None)):
                upgrade = up.Upgrade(7, self.new, home=self.home, describe=lambda pid: {**facts, "me": self.user}, elevated=lambda pid=None, answers={None: ours, 5: its}: answers[pid])
                plan = upgrade.plan()
                self.assertEqual((upgrade.account, "user" in plan), (account, False), "an administrator's terminal gives its rights to nobody (#475)")

    @unittest.skipUnless(os.name == "nt", "Windows")
    def test_windows_says_who_has_the_rights_of_an_administrator(self):
        import ctypes
        ours = bool(ctypes.windll.shell32.IsUserAnAdmin())
        self.assertEqual((up.windows_process.elevated(), up.windows_process.elevated(os.getpid())), (ours, ours))
        self.assertIsNone(up.windows_process.elevated(4), "nobody may ask that of the system itself")


if __name__ == "__main__":
    unittest.main()
