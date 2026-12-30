"""Regression tests for #88 (deterministic archive + pure-Python .whl + SAC WinError 4551 shim) and #70/#49 (detached rollout + /health PID anchor)."""
from __future__ import annotations

import base64
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from waymark_browser import __version__, app, win_shim

REPO = Path(__file__).resolve().parents[2]


def _load_script(name: str):
    path = REPO / "scripts" / f"{name}.py"
    if not path.is_file():
        raise unittest.SkipTest(f"missing {path}")
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


release_archive = _load_script("release_archive")
rollout_windows = _load_script("rollout_windows")


def _git_ok() -> bool:
    return shutil.which("git") is not None and (REPO / ".git").exists()


@unittest.skipUnless(_git_ok(), "needs git checkout")
class DeterministicArchiveAndWheelTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-issue88-"))
        self.addCleanup(shutil.rmtree, self.temp, True)

    def test_release_zip_is_byte_deterministic_and_embeds_installable_pure_wheel(self):
        zip_a = release_archive.build("HEAD", self.temp / "a.zip")
        zip_b = release_archive.build("HEAD", self.temp / "b.zip")
        sha_a = hashlib.sha256(zip_a.read_bytes()).hexdigest()
        sha_b = hashlib.sha256(zip_b.read_bytes()).hexdigest()
        self.assertEqual(sha_a, sha_b)
        self.assertEqual(release_archive.check(zip_a), [])

        with zipfile.ZipFile(zip_a) as zf:
            infos = zf.infolist()
            names = [i.filename for i in infos]
            self.assertEqual(names, sorted(names))
            for info in infos:
                self.assertEqual(info.date_time, (2020, 1, 1, 0, 0, 0))
                self.assertEqual(info.create_system, 3)
            version = json.loads(zf.read("package.json"))["version"]
            wheel_arc = f"cli/dist/waymark_browser-{version}-py3-none-any.whl"
            self.assertIn(wheel_arc, names)
            wheel_path = self.temp / Path(wheel_arc).name
            wheel_path.write_bytes(zf.read(wheel_arc))

        with zipfile.ZipFile(wheel_path) as wf:
            wnames = set(wf.namelist())
            dist_info = f"waymark_browser-{version}.dist-info"
            self.assertIn("waymark_browser/__init__.py", wnames)
            self.assertIn("waymark_browser/cli.py", wnames)
            self.assertIn(f"{dist_info}/METADATA", wnames)
            self.assertIn(f"{dist_info}/WHEEL", wnames)
            self.assertIn(f"{dist_info}/entry_points.txt", wnames)
            self.assertIn(f"{dist_info}/RECORD", wnames)
            self.assertNotIn("waymark_browser/app-source.tar.gz", wnames)
            # Verify every RECORD sha256 & byte size matches wheel contents.
            for line in wf.read(f"{dist_info}/RECORD").decode("utf-8").splitlines():
                member, digest, size = line.split(",")
                if member == f"{dist_info}/RECORD":
                    self.assertEqual((digest, size), ("", ""))
                else:
                    raw = wf.read(member)
                    expected = "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(raw).digest()).rstrip(b"=").decode("ascii")
                    self.assertEqual(digest, expected)
                    self.assertEqual(int(size), len(raw))

        # Offline install from the embedded wheel into an isolated target dir (zero network, zero hatchling).
        target_site = self.temp / "offline-site"
        done = subprocess.run(
            [sys.executable, "-m", "pip", "install", "--no-index", "--no-deps", "--no-build-isolation",
             "--disable-pip-version-check", "--target", str(target_site), str(wheel_path)],
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        probe = subprocess.run(
            [sys.executable, "-c", "import waymark_browser as w; print(w.__version__)"],
            env={**os.environ, "PYTHONPATH": str(target_site)},
            capture_output=True, text=True, check=True, timeout=30,
        )
        self.assertEqual(probe.stdout.strip(), version)


class SmartAppControlShimTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-sac-88-"))
        self.addCleanup(shutil.rmtree, self.temp, True)

    def _sac_error(self) -> OSError:
        err = OSError("Smart App Control blocked this application")
        err.winerror = 4551
        return err

    def test_winerror_4551_renames_exe_and_creates_working_cmd_shim(self):
        scripts_dir = self.temp / "Scripts"
        scripts_dir.mkdir()
        fake_exe = scripts_dir / "waymark.exe"
        fake_exe.write_bytes(b"MZ-unsigned-distlib-stub")

        def blocked_runner(cmd, **kwargs):
            raise self._sac_error()

        resolved, repaired = win_shim.ensure_waymark_command(
            fake_exe, python_exe=sys.executable, runner=blocked_runner, windows=True
        )
        self.assertTrue(repaired)
        shim = scripts_dir / "waymark.cmd"
        self.assertEqual(Path(resolved), shim)
        self.assertFalse(fake_exe.exists())
        self.assertTrue((scripts_dir / "waymark.exe.sac-blocked").is_file())
        content = shim.read_text(encoding="utf-8")
        self.assertIn(f'"{sys.executable}" -m waymark_browser %*', content)

        if os.name == "nt":
            out = subprocess.check_output(
                [str(shim), "--version"],
                env={**os.environ, "PYTHONPATH": str(REPO / "cli" / "src")},
                text=True, timeout=30,
            ).strip()
            self.assertEqual(out, f"waymark-browser {__version__}")

    @unittest.skipUnless(os.name == "nt", "cmd.exe")
    def test_the_shim_finds_a_python_below_a_folder_with_other_letters(self):
        import _winapi
        home = self.temp / "Jörg 陈星宇 100%"
        (home / "Python/Scripts").mkdir(parents=True)
        _winapi.CreateJunction(str(Path(sys.executable).parent), str(home / "Python/here"))
        self.addCleanup(os.rmdir, home / "Python/here")
        shim = win_shim.write_cmd_shim(home / "Python/Scripts", str(home / "Python/here" / Path(sys.executable).name))
        done = subprocess.run([str(shim), "--version"], env={**os.environ, "PYTHONPATH": str(REPO / "cli" / "src")},
                              capture_output=True, timeout=60, creationflags=0x08000000)
        self.assertEqual(done.stdout.decode().strip(), f"waymark-browser {__version__}", done.stderr)

    def test_doctor_reports_repaired_shim_and_stays_quiet_when_healthy(self):
        scripts_dir = self.temp / "Scripts"
        scripts_dir.mkdir()
        fake_exe = scripts_dir / "waymark.exe"
        fake_exe.write_bytes(b"MZ-stub")
        rows = win_shim.doctor_shim_row(
            fake_exe, python_exe=sys.executable,
            runner=lambda *a, **kw: (_ for _ in ()).throw(self._sac_error()), windows=True,
        )
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], "CLI shim")
        self.assertTrue(rows[0][2])
        self.assertIn("4551", rows[0][1])

        healthy = win_shim.doctor_shim_row(
            scripts_dir / "waymark.cmd", python_exe=sys.executable,
            runner=lambda *a, **kw: SimpleNamespace(returncode=0), windows=True,
        )
        self.assertEqual(healthy, [])


class RolloutDetachedAndPidAnchorTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-rollout-70-"))
        self.addCleanup(shutil.rmtree, self.temp, True)

    def test_write_launch_script_isolates_env_and_redirects_stdio(self):
        app_dir = self.temp / "release-app"
        app_dir.mkdir()
        env = {
            "WAYMARK_CONFIG": "./rollout.json",
            "WAYMARK_PORT": "19510",
            "WAYMARK_INPROCESS": "1",
            "WAYMARK_ROLLOUT_BACKGROUND": "1",
        }
        script = rollout_windows.write_launch_script(
            app_dir, app_dir / "node.exe", app_dir / "dist/index.js", env, app_dir / "startup.log"
        )
        text = script.read_text(encoding="utf-8")
        self.assertIn('set "WAYMARK_PORT=19510"', text)
        self.assertIn('set "WAYMARK_CONFIG=./rollout.json"', text)
        self.assertIn('set "ELECTRON_RUN_AS_NODE="', text)
        self.assertIn('set "HTTPS_PROXY="', text, "the exit of whoever runs it is not the exit of the instance (#360)")
        self.assertIn('>> "%LOG%" 2>&1 < NUL', text)
        self.assertIn(f'"{app_dir / "startup.log"}"', text)
        own = rollout_windows.write_launch_script(app_dir, "node", "x", {**env, "https_proxy": "http://127.0.0.1:7"}, app_dir / "startup.log").read_text(encoding="utf-8")
        self.assertIn('set "https_proxy=http://127.0.0.1:7"', own)
        self.assertNotIn('set "HTTPS_PROXY="', own)

    @unittest.skipUnless(os.name == "nt", "cmd.exe")
    def test_a_log_that_a_kept_browser_still_holds_does_not_stop_the_start(self):
        app_dir = self.temp / "release 100% (x86)"
        app_dir.mkdir()
        entry, first, second = app_dir / "hello.py", app_dir / "startup.log", app_dir / "startup-2.log"
        entry.write_text("print('started')")
        script = rollout_windows.write_launch_script(app_dir, sys.executable, entry, {}, first)
        start = lambda: subprocess.run(["cmd.exe", "/d", "/c", str(script)], capture_output=True, timeout=30)
        self.assertEqual(start().returncode, 0)
        self.assertEqual((first.read_text().split(), second.exists()), (["started"], False))
        # What the browser does: a process that lives on with the handle cmd opened for its parent.
        holder = subprocess.Popen(f'cmd.exe /d /c "more >> "{first}""', stdin=subprocess.PIPE)
        try:
            for _ in range(100):
                try:
                    first.open("a").close()
                    time.sleep(0.05)
                except PermissionError:
                    break
            else:
                self.fail("the log is not held")
            self.assertEqual(start().returncode, 0)
            self.assertEqual(second.read_text().split(), ["started"])
        finally:
            holder.communicate(timeout=30)
        self.assertEqual(start().returncode, 0)
        self.assertEqual(first.read_text().split(), ["started", "started"], "the usual name again once it is free")

    @unittest.skipUnless(os.name == "nt", "cmd.exe")
    def test_what_is_launched_starts_in_any_folder_a_user_can_have(self):
        from waymark_browser import service
        ways = {"rollout": lambda script, app: rollout_windows.launch_detached(script, app, rollout_windows.clean_env(), desktop=False, session_id=1),
                "service": lambda script, app: subprocess.Popen(service.command_of(script), cwd=script.parent, creationflags=0x08000000)}
        for name in ("Jörg 陈星宇", "R&D", "My (old) & new^", "a,b;c=d 50%"):
            for way, launch in ways.items():
                with self.subTest(folder=name, way=way):
                    app_dir = self.temp / name / way
                    app_dir.mkdir(parents=True)
                    (app_dir / "hello.py").write_text("print('started')")
                    log = app_dir / "startup.log"
                    process = launch(rollout_windows.write_launch_script(app_dir, sys.executable, app_dir / "hello.py", {}, log, app_dir / "launch.cmd"), app_dir)
                    for _ in range(100):
                        if log.is_file() and log.read_text():
                            break
                        time.sleep(0.1)
                    self.assertEqual(log.read_text() if log.is_file() else "no log", "started\n")
                    if way == "service":
                        process.wait(10)

    def test_launch_detached_session0_desktop_and_breakaway_fallbacks(self):
        script = self.temp / "launch-detached.cmd"
        script.write_text("@echo off\r\n", encoding="utf-8")
        calls: list[tuple] = []

        # 1) --mode desktop in Session 0 escapes via Interactive ScheduledTask (never calls Popen).
        kind = rollout_windows.launch_detached(
            script, self.temp, {}, desktop=True, session_id=0,
            popen=lambda *a, **kw: self.fail("Popen must not run for desktop in Session 0"),
            task_launcher=lambda s, c, *, interactive, task_name: calls.append(("task", interactive, task_name)),
            task_name="TestDesktopTask",
        )
        self.assertEqual(kind, "scheduled_task_interactive")
        self.assertEqual(calls, [("task", True, "TestDesktopTask")])

        # 2) --mode server prefers BREAKAWAY_FROM_JOB + DEVNULL stdio, with a console that has no window.
        popen_kwargs: dict = {}
        def fake_popen(cmd, **kw):
            popen_kwargs.update(kw)
            return SimpleNamespace(pid=12345)

        kind = rollout_windows.launch_detached(script, self.temp, {}, desktop=False, session_id=0, popen=fake_popen)
        self.assertEqual(kind, "breakaway")
        flags = popen_kwargs["creationflags"]
        self.assertFalse(flags & 0x00000008, "DETACHED_PROCESS: the script would have no console to switch to UTF-8")
        self.assertTrue(flags & rollout_windows.CREATE_NEW_PROCESS_GROUP)
        self.assertTrue(flags & rollout_windows.CREATE_BREAKAWAY_FROM_JOB)
        self.assertTrue(flags & rollout_windows.CREATE_NO_WINDOW)
        self.assertEqual(popen_kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(popen_kwargs["stdout"], subprocess.DEVNULL)
        self.assertEqual(popen_kwargs["stderr"], subprocess.DEVNULL)

        # 3) Breakaway WinError 5 falls back cleanly to Win32_Process.Create (WMI).
        def denied_popen(*a, **kw):
            err = PermissionError(13, "Access is denied")
            err.winerror = 5
            raise err

        wmi_calls: list[Path] = []
        kind = rollout_windows.launch_detached(
            script, self.temp, {}, desktop=False, session_id=0,
            popen=denied_popen, wmi_launcher=lambda s, c: wmi_calls.append(s),
        )
        self.assertEqual(kind, "wmi")
        self.assertEqual(wmi_calls, [script])

        # 4) If both Breakaway and WMI fail, falls back cleanly to ScheduledTask.
        fallback_tasks: list[bool] = []
        kind = rollout_windows.launch_detached(
            script, self.temp, {}, desktop=False, session_id=0,
            popen=denied_popen,
            wmi_launcher=lambda *a: (_ for _ in ()).throw(RuntimeError("wmi disabled")),
            task_launcher=lambda s, c, *, interactive, task_name: fallback_tasks.append(interactive),
        )
        self.assertEqual(kind, "scheduled_task")
        self.assertEqual(fallback_tasks, [False])

    def test_another_user_is_started_through_a_task_of_theirs_from_any_session(self):
        script = self.temp / "launch.cmd"
        for session in (0, 1):
            calls = []
            kind = rollout_windows.launch_detached(
                script, self.temp, {}, desktop=True, session_id=session, user=r"PC\o'neil", task_name="T",
                popen=lambda *a, **kw: self.fail("Popen would start it as the wrong user"),
                task_launcher=lambda s, c, **options: calls.append(options),
            )
            self.assertEqual((kind, calls), ("scheduled_task_interactive", [{"interactive": True, "task_name": "T", "user": r"PC\o'neil"}]))

    def test_task_scheduler_says_when_nothing_was_started(self):
        commands = []

        def launch(stdout, returncode=0, stderr="", **options):
            def runner(cmd, **_):
                commands.append(cmd[-1])
                return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)
            rollout_windows._launch_via_scheduled_task(self.temp / "launch.cmd", self.temp, interactive=True, task_name="T", runner=runner, **options)

        launch("267009\n", user=r"PC\o'neil")  # SCHED_S_TASK_RUNNING
        self.assertIn(r"-UserId 'PC\o''neil' -LogonType Interactive", commands[-1])
        launch("")  # a Windows that does not say is no failure
        self.assertIn("-UserId $env:USERNAME ", commands[-1])
        for code in ("267011", "267045"):  # has not run yet, queued: nobody of that name is signed in
            with self.assertRaisesRegex(RuntimeError, r"did not start it as PC\\shop .*signed in"):
                launch(code + "\r\n", user=r"PC\shop")
        with self.assertRaisesRegex(RuntimeError, "ended at once with code 0x1$"):
            launch("1\n", user=r"PC\shop")
        launch("267009 Running\r\n")
        launch("0 Running\n")  # both have to say that it is over
        with self.assertRaisesRegex(RuntimeError, r"started as PC\\shop, it ended at once$"):  # conhost answers 0 whatever ended in it
            launch("0 Ready\n", user=r"PC\shop")
        with self.assertRaisesRegex(RuntimeError, "ScheduledTask launch failed: Access is denied"):
            launch("", returncode=1, stderr="Access is denied")

    def test_release_start_anchors_pid_and_started_at_from_health_endpoint(self):
        fake_home = self.temp / ".waymark"
        version = "0.26.0"
        commit = "a" * 40
        sha = "b" * 64
        app_dir = (fake_home / "releases" / f"{version}-{commit[:12]}").resolve()
        app_dir.mkdir(parents=True)
        started_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        listener_pid = 88421
        state = {"pid": listener_pid, "startedAt": started_at}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass
            def do_GET(self):
                if self.path == "/health":
                    body = json.dumps({"ok": True, "version": version, "appDir": str(app_dir), **state}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                elif self.path == "/readyz":
                    body = json.dumps({"ok": True}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                req = json.loads(self.rfile.read(length) or b"{}")
                body = json.dumps({
                    "jsonrpc": "2.0", "id": req.get("id", 1),
                    "result": {"tools": [{"name": "tabs"}, {"name": "read"}]},
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)

        opts = SimpleNamespace(version=version, sha256=sha, commit=commit, port=port, mode="server")
        rel = rollout_windows.Release(opts)
        rel.home = fake_home
        rel.app = app_dir
        rel.record = app_dir / "deployment.json"
        rel.process = app_dir / "launched.json"
        rel.manifest = dict(port=port, release=sha, commit=commit, app_dir=str(app_dir))
        old_install = {"port": port - 1, "app_dir": str(fake_home / "old")}
        rollout_windows.write(rel.record, {"new": rel.manifest, "old": old_install, "mode": "server", "version": version})

        with patch.object(rel, "preflight", return_value=old_install):
            result = rel.start(timeout_s=5, poll_interval=0.05, launcher=lambda *a, **kw: "wmi")

        self.assertEqual(result["pid"], listener_pid)
        launched = rollout_windows.read(rel.process)
        self.assertEqual(launched["pid"], listener_pid)
        self.assertEqual(launched["startedAt"], started_at)
        self.assertEqual(launched["launcher"], "wmi")
        self.assertEqual(rel.identity(), (listener_pid, started_at))

        # Changing listener startedAt or PID must fail identity verification.
        state["startedAt"] = "2026-01-01T00:00:00Z"
        with self.assertRaisesRegex(RuntimeError, "Wrong listener"):
            rel.identity()

    def test_find_and_install_bundled_wheel_uses_offline_flags(self):
        app_dir = self.temp / "rel"
        dist_dir = app_dir / "cli" / "dist"
        dist_dir.mkdir(parents=True)
        whl = dist_dir / "waymark_browser-0.26.0-py3-none-any.whl"
        whl.write_bytes(b"PK")
        self.assertEqual(rollout_windows.find_bundled_wheel(app_dir, "0.26.0"), whl)
        seen: list[list[str]] = []
        rollout_windows.install_bundled_wheel(whl, self.temp, python_exe="python.exe", runner=lambda cmd, cwd: seen.append(cmd))
        self.assertEqual(len(seen), 1)
        for flag in ("--no-index", "--no-deps", "--no-build-isolation", str(whl)):
            self.assertIn(flag, seen[0])



class StageVerification(unittest.TestCase):
    """Staging checks the release files beside the archive and refuses an older version (#115)."""

    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-stage-"))
        self.addCleanup(shutil.rmtree, self.temp, True)
        self.archive = self.temp / "waymark-2.0.0.zip"
        with zipfile.ZipFile(self.archive, "w") as bundle:
            bundle.writestr("package.json", json.dumps({"version": "2.0.0"}))
        (self.temp / "old").mkdir()

    def release(self, **options):
        opts = SimpleNamespace(port=9999, version="2.0.0", sha256=hashlib.sha256(self.archive.read_bytes()).hexdigest(), commit="d" * 40, mode="server", **options)
        with patch.object(Path, "home", return_value=self.temp):
            return rollout_windows.Release(opts)

    def publish(self, commit):
        verify = rollout_windows.verify_release
        item = {"name": self.archive.name, "kind": "source", "platform": "any", "arch": "any", "size": self.archive.stat().st_size, "sha256": verify.sha256_file(self.archive)}
        manifest = self.temp / verify.MANIFEST_NAME
        manifest.write_text(json.dumps({"schema": 1, "version": "2.0.0", "tag": "v2.0.0", "commit": commit, "artifacts": [item]}))
        (self.temp / verify.SUMS_NAME).write_text(f"{item['sha256']}  {item['name']}\n{verify.sha256_file(manifest)}  {manifest.name}\n")

    def test_the_manifest_beside_the_archive_has_to_describe_it(self):
        with self.assertRaisesRegex(RuntimeError, "no SHA256SUMS.txt and no build-manifest.json"):
            self.release().verify_published(self.archive)  # --sha256 alone vouches for nothing (#49)
        self.assertFalse(self.release(allow_unverified=True).verify_published(self.archive), "a build of this machine, said on purpose")
        self.publish("d" * 40)
        self.assertTrue(self.release().verify_published(self.archive))
        self.publish("e" * 40)
        with self.assertRaisesRegex(RuntimeError, "another build"):
            self.release().stage(self.archive, self.temp)
        (self.temp / rollout_windows.verify_release.SUMS_NAME).unlink()
        for options in ({}, {"allow_unverified": True}):  # half of the release files is no local build
            with self.assertRaisesRegex(RuntimeError, "no SHA256SUMS.txt, so nothing published vouches"):
                self.release(**options).stage(self.archive, self.temp)

    def test_an_older_version_is_not_staged(self):
        (self.temp / "old/package.json").write_text(json.dumps({"version": "2.0.1"}))
        self.publish("d" * 40)
        release = self.release()
        with patch.object(release, "preflight", return_value={"port": 1, "app_dir": str(self.temp / "old")}):
            with self.assertRaisesRegex(SystemExit, "Refusing to downgrade Waymark 2.0.1 to 2.0.0"):
                release.stage(self.archive, self.temp)
        self.assertFalse(release.app.exists())


class InstalledCommandLine(unittest.TestCase):
    """Where the command line is installed is asked of the Python that has it, not guessed (#210)."""

    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-cli-")).resolve()
        self.addCleanup(shutil.rmtree, self.temp, True)
        self.home = self.temp / ".waymark"
        self.home.mkdir()
        with patch.object(Path, "home", return_value=self.temp):
            self.release = rollout_windows.Release(SimpleNamespace(port=self.free_port(), version="2.0.0", sha256="a" * 64, commit="d" * 40, mode="server"))

    @staticmethod
    def free_port():
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            return probe.getsockname()[1]

    def put(self, site_packages):
        package = Path(site_packages) / "waymark_browser"
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("raise ImportError('a broken installation is found all the same')")
        return package / "__init__.py"

    def test_found_in_a_virtual_environment_a_user_folder_or_nowhere(self):
        ask = lambda python, folders: subprocess.run([str(python), "-c", f"import site, sysconfig; print({folders})"], capture_output=True, text=True, check=True).stdout.strip()
        for name in ("env", "Umgebung ü"):  # both kinds of environment: with a package, and without
            subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(self.temp / name)], check=True)
        python = next(path for path in (self.temp / "env/Scripts/python.exe", self.temp / "env/bin/python") if path.exists())
        other = next(path for path in (self.temp / "Umgebung ü/Scripts/python.exe", self.temp / "Umgebung ü/bin/python") if path.exists())
        self.assertIsNone(rollout_windows.installed_cli(self.home, python_exe=str(python)))
        common = self.put(ask(python, "sysconfig.get_path('purelib')"))  # the same place as a Python for all users: its own site-packages
        self.assertTrue(rollout_windows.installed_cli(self.home, python_exe=str(python)).samefile(common))
        accented = self.put(next(iter((self.temp / "Umgebung ü").rglob("site-packages"))))
        self.assertTrue(rollout_windows.installed_cli(self.home, python_exe=str(other)).samefile(accented))
        if sys.prefix == sys.base_prefix:
            with patch.dict(os.environ, {"PYTHONUSERBASE": str(self.temp / "user")}):
                own = self.put(ask(sys.executable, "site.getusersitepackages()"))
                self.assertTrue(rollout_windows.installed_cli(self.home).samefile(own))

    def test_staging_needs_no_command_line_and_admitting_says_what_is_missing(self):
        rollout_windows.write(self.release.install, {"port": 1, "app_dir": "x"})
        with patch.object(rollout_windows, "ports", return_value=(1, {})), patch.object(rollout_windows, "installed_cli", return_value=None):
            self.assertEqual(self.release.preflight()["port"], 1)
            with self.assertRaisesRegex(RuntimeError, "has no waymark-browser.*nothing was changed"):
                self.release.writable_cli()
        pointer = self.put(self.temp / "all users")
        with patch.object(rollout_windows, "installed_cli", return_value=pointer):
            self.assertEqual(self.release.writable_cli(), pointer)
            with patch.object(rollout_windows.tempfile, "TemporaryFile", side_effect=PermissionError), self.assertRaisesRegex(RuntimeError, "as administrator; nothing was changed"):
                self.release.writable_cli()


if __name__ == "__main__":
    unittest.main()
