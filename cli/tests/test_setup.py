import contextlib
import io
import json
import os
import re
import ssl
import subprocess
import sys
import tarfile
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import patch

from waymark_browser import app


def isolated_home(test):
    """Point WAYMARK_HOME at a temporary folder so setup never records anything in the real ~/.waymark."""
    temp = tempfile.TemporaryDirectory()
    test.addCleanup(temp.cleanup)
    env = patch.dict(os.environ, {"WAYMARK_HOME": temp.name})
    env.start()
    test.addCleanup(env.stop)
    os.environ.pop("WAYMARK_APP_DIR", None)
    return Path(temp.name)


def make_app(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "package.json").write_text(json.dumps({"name": "waymark-browser"}), encoding="utf-8")
    return directory


def release_archive() -> bytes:
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:gz") as tar:
        data = json.dumps({"name": "waymark-browser"}).encode()
        member = tarfile.TarInfo("release/package.json")
        member.size = len(data)
        tar.addfile(member, io.BytesIO(data))
    return archive.getvalue()


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.home = isolated_home(self)

    def test_electron_repair_and_recheck(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            pkg = target / "node_modules" / "electron"
            (pkg / "dist").mkdir(parents=True)
            (pkg / "path.txt").write_text("")  # The dist directory is not an executable.
            (pkg / "install.js").touch()
            env = {"ELECTRON_MIRROR": "https://mirror.example/"}

            def install(command, cwd, inherited, download_dir):
                self.assertEqual(command, ["node", "install.js"])
                self.assertEqual(cwd, pkg)
                self.assertEqual(inherited["ELECTRON_MIRROR"], env["ELECTRON_MIRROR"])
                self.assertEqual(inherited["TEMP"], str(download_dir))
                (pkg / "path.txt").write_text("electron.exe")
                binary = pkg / "dist" / "electron.exe"
                binary.touch()
                binary.chmod(0o755)

            with patch.object(app, "tool", return_value="node"), patch.object(app, "run_install", side_effect=install) as run:
                app.ensure_electron(target, env)
                app.ensure_electron(target, env)
                run.assert_called_once()

    def test_unsuccessful_electron_repair_is_an_install_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            pkg = target / "node_modules" / "electron"
            pkg.mkdir(parents=True)
            (pkg / "install.js").touch()
            for failure in (None, SystemExit("exit 1"), OSError("node unavailable")):
                with self.subTest(failure=failure), patch.object(app, "tool", return_value="node"), patch.object(app, "run_install", side_effect=failure):
                    with self.assertRaisesRegex(SystemExit, "ELECTRON_MIRROR"):
                        app.ensure_electron(target, {})

    def test_electron_retries_with_mirror_after_failure(self):
        target = self.home / "app"
        pkg = target / "node_modules" / "electron"
        pkg.mkdir(parents=True)
        (pkg / "install.js").touch()
        env = {"npm_config_electron_mirror": "https://primary.example/"}
        with patch.object(app, "tool", return_value="node"), \
                patch.object(app, "run_install", side_effect=(SystemExit("timeout"), None)) as runner, \
                patch.object(app, "electron_binary", side_effect=(None, pkg / "dist/electron")), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            app.ensure_electron(target, env)
        self.assertEqual(runner.call_count, 2)
        first, second = (c.args[2] for c in runner.call_args_list)
        self.assertEqual(first["npm_config_electron_mirror"], env["npm_config_electron_mirror"])
        self.assertNotIn("npm_config_electron_mirror", second)
        self.assertEqual(second["ELECTRON_MIRROR"], app.ELECTRON_MIRROR)
        self.assertIn(f"Retrying with {app.ELECTRON_MIRROR}", output.getvalue())

    def test_npm_registry_retry_does_not_repeat_electron_or_build(self):
        with patch.object(app, "node_version", return_value=(22, 13, 0)), \
                patch.object(app, "tool", return_value="npm"), \
                patch.object(app, "run_install", side_effect=(SystemExit("timeout"), None)) as runner, \
                patch.object(app, "ensure_electron") as electron, patch.object(app, "run") as build, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            app.build(self.home)
        first, second = (c.args for c in runner.call_args_list)
        self.assertFalse(any(arg.startswith("--registry=") for arg in first[0]))
        self.assertEqual(first[0][-1], "--fetch-retries=0")
        self.assertEqual(second[0][1], "ci")
        self.assertIn(f"--registry={app.NPM_MIRROR}", second[0])
        self.assertIn("--replace-registry-host=npmjs", second[0])
        self.assertIn("--fetch-retries=2", second[0])
        self.assertEqual(first[2]["ELECTRON_SKIP_BINARY_DOWNLOAD"], "1")
        self.assertIn(f"Retrying with {app.NPM_MIRROR}", output.getvalue())
        self.assertEqual(electron.call_count, 1)
        self.assertEqual(build.call_count, 1)

    def test_quiet_install_is_killed_at_idle_limit(self):
        with patch.object(app, "INSTALL_IDLE_LIMIT", 0.3), contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(SystemExit, "No progress for 0.3 s"):
                app.run_install([sys.executable, "-c", "import time; time.sleep(60)"], self.home, dict(os.environ))

    def test_npm_failed_fetches_do_not_count_as_progress(self):
        self.assertTrue(app.npm_progress("npm http fetch GET 200 https://example.com/package.tgz 10ms"))
        self.assertTrue(app.npm_progress("npm http cache package@1.0.0 0ms (cache hit)"))
        self.assertFalse(app.npm_progress("npm http fetch GET https://example.com/package.tgz attempt 1 failed with 503"))
        self.assertFalse(app.npm_progress("npm http fetch GET 503 https://example.com/package.tgz 10ms"))

    def test_bundled_source_is_used_without_github(self):
        bundled = self.home / "bundle.tar.gz"
        bundled.write_bytes(release_archive())
        with patch.object(app, "APP_ARCHIVE", bundled), patch.object(app, "download") as download:
            target = app.setup(None, None, skip_install=True)
        download.assert_not_called()
        self.assertTrue((target / "package.json").is_file())
        marker = json.loads((target / app.SOURCE_MARKER).read_text(encoding="utf-8"))
        self.assertTrue(marker["bundled"])
        self.assertEqual(marker["version"], app.__version__)
        self.assertEqual(len(marker["sha256"]), 64)

    def test_a_waymark_that_runs_keeps_its_files(self):
        """Closing the window leaves it running. Setup then took the files away under it, and `npm ci` failed at the Electron in use."""
        bundled = self.home / "bundle.tar.gz"
        bundled.write_bytes(release_archive())
        target = make_app(self.home / "app")
        (target / "old.js").touch()
        lock = target / "data" / "electron-profile" / "waymark-userdata.lock"
        lock.parent.mkdir(parents=True)

        def held(pid=os.getpid(), started="2099-01-01T00:00:00.000Z"):
            lock.write_text(json.dumps({"pid": pid, "port": 9777, "startedAt": started}), encoding="utf-8")

        def setup():
            with patch.object(app, "APP_ARCHIVE", bundled), contextlib.redirect_stdout(io.StringIO()):
                app.setup(None, None, skip_install=True)
        with patch.object(app.instances, "answering", return_value={}) as answering:
            held()
            with self.assertRaisesRegex(SystemExit, "running from .*waymark stop --port 9777"):
                setup()
            self.assertTrue((target / "old.js").exists())
            lock.unlink()
            answering.return_value = {9778: {"mcp": "/mcp", "appDir": str(target)}, 9779: {"mcp": "/mcp", "appDir": str(self.home / "another")}}
            with self.assertRaisesRegex(SystemExit, "waymark stop --port 9778"):
                setup()
            self.assertTrue((target / "old.js").exists())
            answering.return_value = {}
            held(started="2001-01-01T00:00:00.000Z")  # its number was given to another program since: this one
            setup()
        self.assertFalse((target / "old.js").exists())

    @unittest.skipUnless(os.name == "nt", "permissions of Windows")
    def test_what_an_administrator_installs_has_no_permissions_of_its_own(self):
        """The folders of tempfile let only their maker in, and a file that is moved out of one keeps that (#460)."""
        def rules(path):
            said = subprocess.run(["icacls", str(path)], capture_output=True, text=True, errors="replace").stdout.replace(str(path), "")
            return sorted(line.replace("(I)", "") for line in re.findall(r"\S.*:\(.*\)", said))
        bundled = self.home / "bundle.tar.gz"
        bundled.write_bytes(release_archive())
        with patch.object(app, "APP_ARCHIVE", bundled), contextlib.redirect_stdout(io.StringIO()):
            target = app.setup(None, None, skip_install=True)
        usual = Path(tempfile.gettempdir()) / f"waymark-usual-{os.getpid()}"
        usual.touch()
        self.addCleanup(usual.unlink)
        self.assertEqual(rules(target / "package.json"), rules(usual))

    def test_explicit_release_bypasses_bundled_source_and_must_exist(self):
        with patch.object(app, "APP_ARCHIVE") as bundled, patch.object(app, "download") as download, \
                patch.object(app, "release_source", side_effect=app.VerificationError("missing tag")) as release:
            ref = f"v{app.__version__}"
            with self.assertRaisesRegex(SystemExit, "missing tag"):
                app.setup(None, ref, skip_install=True)
        bundled.read_bytes.assert_not_called()
        release.assert_called_once_with(ref)
        download.assert_not_called()

    def test_absent_bundle_uses_the_published_release_and_nothing_else(self):
        missing = urllib.error.HTTPError("https://example.invalid", 404, "Not Found", {}, None)
        with patch.object(app, "APP_ARCHIVE", self.home / "missing.tar.gz"), patch("urllib.request.urlopen", side_effect=missing) as urlopen:
            with self.assertRaisesRegex(SystemExit, "cannot be verified"):
                app.setup(None, None, skip_install=True)
        self.assertEqual(urlopen.call_count, 1)
        self.assertIn(f"/releases/download/v{app.__version__}/", urlopen.call_args.args[0])
        self.assertFalse((self.home / "app").exists())

    def test_unrelated_directory_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as temp:
            sentinel = Path(temp) / "notes.txt"
            sentinel.write_text("keep me", encoding="utf-8")
            with patch.object(app, "download") as download:
                with self.assertRaisesRegex(SystemExit, "Refusing to replace"):
                    app.setup(temp, None, skip_install=True)
                download.assert_not_called()
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep me")

    def test_source_checkout_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            (target / "package.json").write_text(json.dumps({"name": "waymark-browser"}))
            (target / ".git").mkdir()
            with patch.object(app, "download") as download:
                with self.assertRaisesRegex(SystemExit, "Refusing to replace"):
                    app.setup(temp, None, skip_install=True)
                download.assert_not_called()

    def test_install_and_upgrade_preserve_user_data(self):
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w:gz") as tar:
            data = json.dumps({"name": "waymark-browser"}).encode()
            member = tarfile.TarInfo("release/package.json")
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
            defaults = b'{"new":true}'
            member = tarfile.TarInfo("release/config/default.json")
            member.size = len(defaults)
            tar.addfile(member, io.BytesIO(defaults))
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "app"
            with patch.object(app, "download", return_value=archive.getvalue()):
                app.setup(str(target), "main", skip_install=True, allow_unverified=True)
                (target / "data").mkdir()
                sentinel = target / "data" / "profile.txt"
                sentinel.write_text("keep profile", encoding="utf-8")
                local = target / "config" / "local.json"
                overrides = b'{"browser":{"allowPageScripts":false}}\n'
                local.write_bytes(overrides)
                shipped = target / "config" / "default.json"
                shipped.write_bytes(b'{"old":true}')
                app.setup(str(target), "main", skip_install=True, allow_unverified=True)
            self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep profile")
            self.assertEqual(local.read_bytes(), overrides)
            self.assertEqual(shipped.read_bytes(), defaults)

    def test_macos_python_without_certificates_is_told_how_to_fix_it(self):
        failure = urllib.error.URLError(ssl.SSLCertVerificationError(1, "certificate verify failed: unable to get local issuer certificate"))
        for platform, hinted in (("darwin", True), ("linux", False), ("win32", False)):
            with self.subTest(platform=platform), patch.object(app.sys, "platform", platform), \
                    patch("urllib.request.urlopen", side_effect=failure):
                with self.assertRaises(SystemExit) as raised:
                    app.download("v0.2.0")
                self.assertIn("certificate verify failed", str(raised.exception))
                self.assertEqual("Install Certificates.command" in str(raised.exception), hinted)

    def test_unreachable_github_is_not_mistaken_for_a_missing_tag(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(app, "APP_ARCHIVE", self.home / "missing.tar.gz"), \
                patch("urllib.request.urlopen", side_effect=urllib.error.URLError("network is unreachable")) as urlopen:
            with self.assertRaisesRegex(SystemExit, "network is unreachable"):
                app.setup(str(Path(temp) / "app"), None, skip_install=True)
            urlopen.assert_called_once()  # no second attempt on main


class AppDirTests(unittest.TestCase):
    def setUp(self):
        self.home = isolated_home(self)
        self.elsewhere = tempfile.TemporaryDirectory()  # a working directory that is not an app
        self.addCleanup(self.elsewhere.cleanup)
        cwd = patch.object(app.os, "getcwd", return_value=self.elsewhere.name)
        cwd.start()
        self.addCleanup(cwd.stop)

    def test_setup_dir_is_remembered_for_start_and_doctor(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "custom" / "app"
            self.assertIsNone(app.find_app_dir())
            with patch.object(app, "download", return_value=release_archive()), contextlib.redirect_stdout(io.StringIO()):
                app.setup(str(target), "main", skip_install=True, allow_unverified=True)
            recorded = json.loads(app.install_file().read_text(encoding="utf-8"))
            self.assertEqual(Path(recorded["app_dir"]), target.resolve())
            self.assertTrue(str(app.install_file()).startswith(str(self.home)))
            self.assertEqual(app.find_app_dir(), target.resolve())

    def test_where_the_command_is_is_left_for_apps_that_do_not_know_the_path_of_a_shell(self):
        """#487: an app opened from the Dock of macOS looks for `waymark` in the folders of the system only."""
        noted = self.home / "command-path"
        with tempfile.TemporaryDirectory() as temp, patch.object(app.shutil, "which", return_value=None), patch.object(app.Path, "home", return_value=Path(temp)):
            own = Path(temp).resolve() / "venv/bin/waymark"
            own.parent.mkdir(parents=True)
            with patch.object(app, "IS_WINDOWS", False), patch.object(app.sys, "executable", str(own.with_name("python"))), patch.object(app.sys, "argv", ["-m"]):
                app.remember_command()
                self.assertFalse(noted.exists(), "a Python without the command")
                own.touch()
                app.remember_command()
                self.assertEqual(noted.read_text(encoding="utf-8").strip(), str(own))
                other = Path(temp) / "other/waymark"
                other.parent.mkdir()
                other.touch()
                with patch.object(app.shutil, "which", return_value=str(other)):
                    app.remember_command()
                self.assertEqual(noted.read_text(encoding="utf-8").strip(), str(own), "another installation that comes first on the path is not this one")
                link = Path(temp) / ".local/bin/waymark"
                link.parent.mkdir(parents=True)
                try:
                    link.symlink_to(own)
                except OSError:
                    self.skipTest("this account cannot make links")
                app.remember_command()
                self.assertEqual(noted.read_text(encoding="utf-8").strip(), str(link), "the link stays when the package is installed anew")
            noted.unlink()
            with patch.object(app, "IS_WINDOWS", True):
                app.remember_command()
            self.assertFalse(noted.exists())

    def test_remembered_dir_comes_after_every_existing_candidate(self):
        with tempfile.TemporaryDirectory() as temp:
            remembered = make_app(Path(temp) / "remembered")
            explicit = make_app(Path(temp) / "explicit")
            from_env = make_app(Path(temp) / "env")
            app.remember_app_dir(remembered)
            self.assertEqual(app.find_app_dir(), remembered.resolve())
            with patch.dict(os.environ, {"WAYMARK_APP_DIR": str(from_env)}):
                self.assertEqual(app.find_app_dir(), from_env.resolve())
                self.assertEqual(app.find_app_dir(str(explicit)), explicit.resolve())
            default = make_app(self.home / "app")
            self.assertEqual(app.find_app_dir(), default.resolve())
            with patch.object(app.os, "getcwd", return_value=str(explicit)):
                (default / "package.json").unlink()
                self.assertEqual(app.find_app_dir(), explicit.resolve())

    def test_stale_or_broken_record_is_ignored(self):
        with tempfile.TemporaryDirectory() as temp:
            app.remember_app_dir(Path(temp) / "gone")
            self.assertIsNone(app.find_app_dir())
        for content in ("not json", "[]", json.dumps({"app_dir": 3})):
            with self.subTest(content=content):
                app.install_file().write_text(content, encoding="utf-8")
                self.assertIsNone(app.find_app_dir())

    def test_unreadable_app_dir_names_the_permission_problem(self):
        with tempfile.TemporaryDirectory() as temp:
            target = make_app(Path(temp) / "app")
            denied = PermissionError(13, "Permission denied")
            for windows, hint in ((True, "icacls"), (False, "sudo")):
                with self.subTest(windows=windows), patch.object(app, "IS_WINDOWS", windows), \
                        patch.object(Path, "read_text", side_effect=denied):
                    with self.assertRaises(app.AppDirUnreadable) as raised:
                        app.find_app_dir(str(target))
                    message = str(raised.exception)
                    self.assertIn("No permission to read", message)
                    self.assertIn(str(target / "package.json"), message)
                    self.assertIn(hint, message)
                    self.assertNotIn("not found", message)

    def test_start_reports_permission_instead_of_app_not_found(self):
        error = app.AppDirUnreadable("No permission to read X/package.json. If Waymark was installed ...")
        with patch.object(app, "find_app_dir", side_effect=error):
            with self.assertRaisesRegex(SystemExit, "No permission to read"):
                app.start(None, None, False, 1, None)

    def test_ensure_ddddocr_installs_it_and_retries_through_the_mirror(self):
        results = iter([False, True])
        runs = []
        def fake_run(command, **_):
            runs.append(command)
            return type("Done", (), {"returncode": 1 if len(runs) == 1 else 0})()
        with patch.object(app, "has_ddddocr", side_effect=lambda *_: next(results)), \
                patch.object(app.subprocess, "run", side_effect=fake_run), contextlib.redirect_stdout(io.StringIO()):
            self.assertTrue(app.ensure_ddddocr())
        self.assertEqual(len(runs), 2)
        self.assertEqual(runs[0][1:5], ["-m", "pip", "install", "--disable-pip-version-check"])
        self.assertEqual(runs[1][-2:], ["-i", app.PYPI_MIRROR])

    def test_ensure_ddddocr_does_nothing_when_installed(self):
        with patch.object(app, "has_ddddocr", return_value=True), patch.object(app.subprocess, "run") as run:
            self.assertTrue(app.ensure_ddddocr())
        run.assert_not_called()

    def test_doctor_shows_the_permission_problem(self):
        error = app.AppDirUnreadable("No permission to read X/package.json.")
        out = io.StringIO()
        with patch.object(app, "find_app_dir", side_effect=error), patch.object(app, "node_version", return_value=(22, 13, 0)), \
                patch.object(app, "tool", return_value="npm"), patch.object(app, "has_ddddocr", return_value=False), \
                patch.object(app.Client, "health", return_value=False), contextlib.redirect_stdout(out):
            self.assertEqual(app.doctor(None, None), 1)
        self.assertRegex(out.getvalue(), r"!!\s+App directory\s+No permission to read")
