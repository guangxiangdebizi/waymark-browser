import contextlib
import io
import json
import os
import plistlib
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from waymark_browser import app, cli, mac_app

HERE = Path(__file__).resolve()
ICON = HERE.parents[2] / "src/app/icon.ico"


def can_link() -> bool:
    with tempfile.TemporaryDirectory() as temp:
        try:
            os.symlink("nowhere", Path(temp) / "link")
            return True
        except OSError:  # Windows without developer mode
            return False


def plist(bundle: Path) -> dict:
    return plistlib.loads((bundle / "Contents/Info.plist").read_bytes())


def write_bundle(bundle: Path, name: str, identifier: str) -> None:
    (bundle / "Contents/Resources").mkdir(parents=True)
    (bundle / "Contents/Info.plist").write_bytes(plistlib.dumps({"CFBundleName": name, "CFBundleIdentifier": identifier, "LSMinimumSystemVersion": "13.0"}))


def write_electron(app_dir: Path) -> Path:
    """An installation as Electron's own installer leaves it on a Mac."""
    electron = mac_app.electron_app(app_dir)
    write_bundle(electron, "Electron", "com.github.Electron")
    (electron / "Contents/MacOS").mkdir()
    binary = electron / "Contents/MacOS/Electron"
    binary.write_text("#!/bin/sh\n")
    binary.chmod(0o755)
    for kind in ("", " (Renderer)"):
        write_bundle(electron / f"Contents/Frameworks/Electron Helper{kind}.app", f"Electron Helper{kind}", "com.github.Electron.helper")
    (electron.parents[1] / "path.txt").write_text("Electron.app/Contents/MacOS/Electron")
    (app_dir / "src/app").mkdir(parents=True)
    shutil.copyfile(ICON, app_dir / "src/app/icon.ico")
    (app_dir / "package.json").write_text(json.dumps({"name": "waymark-browser", "version": "1.2.3"}))
    return electron


class IconTests(unittest.TestCase):
    def test_the_icon_of_windows_becomes_one_of_macos(self):
        found, data, at = [], mac_app.icns(ICON.read_bytes()), 8
        self.assertEqual((data[:4], struct.unpack(">I", data[4:8])[0]), (b"icns", len(data)))
        while at < len(data):
            kind, size = data[at:at + 4], struct.unpack(">I", data[at + 4:at + 8])[0]
            self.assertTrue(data[at + 8:].startswith(b"\x89PNG"))
            found.append((kind, struct.unpack(">I", data[at + 24:at + 28])[0]))
            at += size
        self.assertEqual(sorted(found), [(b"ic07", 128), (b"ic08", 256), (b"ic11", 32), (b"ic12", 64), (b"ic13", 256)])


@unittest.skipUnless(can_link(), "this computer allows no links")
class BundleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.home, self.app, self.apps = self.root / "home", self.root / "home/app", self.root / "Applications"
        self.home.mkdir()
        self.electron, self.calls = write_electron(self.app), []
        for change in (patch.object(mac_app, "on_mac", return_value=True), patch.dict(os.environ, {"WAYMARK_HOME": str(self.home), "PATH": "/some/bin"})):
            change.start()
            self.addCleanup(change.stop)

    def run_tool(self, command, **_):
        self.calls.append(command)
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    def name(self, port=9515, **options):
        mac_app.name_electron(self.app, "1.2.3", port, run=options.get("run", self.run_tool))

    def test_the_bundle_says_waymark_and_the_old_path_still_leads_to_the_program(self):
        self.name()
        bundle = self.electron.with_name("Waymark.app")
        self.assertEqual({key: plist(bundle)[key] for key in ("CFBundleName", "CFBundleDisplayName", "CFBundleIdentifier", "CFBundleShortVersionString", "CFBundleIconFile", "LSMinimumSystemVersion")},
                         {"CFBundleName": "Waymark", "CFBundleDisplayName": "Waymark", "CFBundleIdentifier": mac_app.IDENTIFIER, "CFBundleShortVersionString": "1.2.3",
                          "CFBundleIconFile": "Waymark.icns", "LSMinimumSystemVersion": "13.0"})
        self.assertEqual(plist(bundle / "Contents/Frameworks/Electron Helper (Renderer).app")["CFBundleName"], "Waymark Helper (Renderer)")
        self.assertTrue(self.electron.is_symlink())
        self.assertEqual(app.electron_binary(self.app), bundle / "Contents/MacOS/Electron", "macOS names a program by the path it was started with")
        start = json.loads((bundle / "Contents/Resources/app/start.json").read_text(encoding="utf-8"))
        self.assertEqual(start, {"command": [sys.executable, "-m", "waymark_browser"], "env": {"PATH": "/some/bin", "WAYMARK_HOME": str(self.home)}, "port": 9515})
        self.assertEqual(json.loads((bundle / "Contents/Resources/app/package.json").read_text())["version"], "1.2.3")
        self.assertEqual([call[:5] for call in self.calls], [["/usr/bin/codesign", "--force", "--deep", "--sign", "-"]], "signed after the last change")
        self.name()
        self.assertEqual(len(self.calls), 1, "done once")

    def test_a_bundle_that_cannot_be_signed_is_used_and_said_so(self):
        with contextlib.redirect_stdout(io.StringIO()) as said:
            self.name(run=lambda *_, **__: SimpleNamespace(returncode=1, stdout="", stderr="no room"))
        self.assertIn("no room", said.getvalue())
        self.assertTrue(app.electron_binary(self.app))

    def place(self, port=9515):
        with contextlib.redirect_stdout(io.StringIO()):
            return mac_app.place(self.app, self.apps, self.home, port, run=self.run_tool)

    def test_the_program_itself_goes_to_applications_in_place_of_the_icon_of_043(self):
        write_bundle(self.apps / "Waymark.app", "Waymark", mac_app.IDENTIFIER + ".opener")
        self.name()
        target = self.place()
        self.assertEqual(plist(target)["CFBundleIdentifier"], mac_app.IDENTIFIER)
        self.assertEqual(app.electron_binary(self.app), target / "Contents/MacOS/Electron")
        self.assertEqual(sorted(path.name for path in self.apps.iterdir()), ["Waymark.app"], "nothing is left beside it")
        self.assertFalse(self.electron.with_name("Waymark.app").exists())
        self.assertEqual(mac_app.read_record(self.home), {"app_dir": str(self.app), "applications": str(self.apps), "port": 9515})

    def test_another_program_of_that_name_stays(self):
        write_bundle(self.apps / "Waymark.app", "Waymark", "org.example.waymark")
        self.name()
        with self.assertRaisesRegex(SystemExit, "belongs to another program"):
            self.place()
        self.assertEqual(plist(self.apps / "Waymark.app")["CFBundleIdentifier"], "org.example.waymark")
        self.assertTrue(app.electron_binary(self.app))

    def test_when_macos_refuses_the_change_what_was_there_stays_and_waymark_can_be_started(self):
        write_bundle(self.apps / "Waymark.app", "Waymark", mac_app.IDENTIFIER)
        self.name()
        rename = Path.rename

        def refuse(path, target):
            if path == self.apps / "Waymark.app":
                raise PermissionError(1, "Operation not permitted")
            return rename(path, target)

        with patch.object(Path, "rename", refuse), self.assertRaisesRegex(SystemExit, "App Management"):
            self.place()
        self.assertTrue((self.apps / "Waymark.app/Contents/Info.plist").is_file())
        self.assertEqual(app.electron_binary(self.app), self.electron.with_name("Waymark.app") / "Contents/MacOS/Electron")
        self.assertEqual(mac_app.read_record(self.home), {})

    def test_a_program_that_was_thrown_away_is_named_and_not_downloaded_again(self):
        self.name()
        shutil.rmtree(self.place())
        self.assertIsNone(app.electron_binary(self.app))
        with patch.object(app, "build") as build, self.assertRaisesRegex(SystemExit, "Waymark.app is gone"):
            (self.app / "dist/app").mkdir(parents=True)
            (self.app / "dist/app/launcher.js").touch()
            app.prepare(self.app, None)
        build.assert_not_called()

    def test_a_later_setup_without_options_keeps_the_icon_up_to_date(self):
        self.name()
        self.place()
        with patch.object(app, "setup_source", return_value=(b"", {})), patch.object(app, "safe_extract", side_effect=lambda _, folder: write_electron(folder)), \
                patch.object(app, "build") as build, patch.object(mac_app, "place") as place, patch.object(app, "ensure_ddddocr"), patch.object(app, "ensure_waymark_command"), \
                contextlib.redirect_stdout(io.StringIO()):
            app.setup(None, None)
        build.assert_called_once_with(self.app, 9515)
        place.assert_called_once_with(self.app, self.apps, self.home, 9515)


class OptionTests(unittest.TestCase):
    def test_applications_is_for_macos(self):
        with patch.object(mac_app, "on_mac", return_value=False), self.assertRaisesRegex(SystemExit, "for macOS"):
            app.setup(None, None, applications="/Applications")


class BecomeTests(unittest.TestCase):
    """What Waymark.app is told when a person opens it."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.program = self.root / "Electron"
        self.program.touch()
        env = patch.dict(os.environ, {"WAYMARK_HOME": str(self.root)})
        env.start()
        self.addCleanup(env.stop)

    def ask(self, *, runs=False, binary=None, script=False):
        if script:
            from waymark_browser import service
            service.launch_script(9516).parent.mkdir(parents=True)
            service.launch_script(9516).touch()
        with patch.object(app.Client, "health", return_value=runs), patch.object(app, "show_window", return_value=True) as show, patch.object(app, "start") as start, \
                patch.object(app, "find_app_dir", return_value=self.root), patch.object(app, "prepare", return_value=([str(binary or self.program), "main.js", "--waymark-inprocess"], {"WAYMARK_PORT": "9516"})), \
                contextlib.redirect_stdout(io.StringIO()) as said, contextlib.redirect_stderr(io.StringIO()):
            start.side_effect = lambda *_, **__: print("Waymark is running.")
            self.assertEqual(cli.main(["start", "--as-process", "77", "--program", str(self.program), "--port", "9516"]), 0)
        return json.loads(said.getvalue()), show.called, start.called

    def test_it_becomes_waymark_itself(self):
        plan, shown, started = self.ask()
        self.assertEqual((plan["args"], plan["cwd"], shown, started), (["main.js", "--waymark-inprocess"], str(self.root), False, False))
        self.assertEqual({key: plan["env"][key] for key in ("WAYMARK_PORT", "WAYMARK_START_WINDOW", "WAYMARK_OPENED_BY_HAND")},
                         {"WAYMARK_PORT": "9516", "WAYMARK_START_WINDOW": "front", "WAYMARK_OPENED_BY_HAND": "1"})
        state = app.read_state()
        self.assertEqual((state["pid"], state["url"]), (77, "http://127.0.0.1:9516"), "`waymark stop` finds it")

    def test_a_waymark_that_runs_comes_to_the_front(self):
        self.assertEqual(self.ask(runs=True), ({}, True, False))

    def test_a_bundle_of_another_setup_starts_the_installed_one(self):
        other = self.root / "Other"
        other.touch()
        self.assertEqual(self.ask(binary=other), ({}, True, True))

    def test_an_instance_with_a_start_script_is_started_by_it(self):
        self.assertEqual(self.ask(script=True), ({}, True, True))


@unittest.skipUnless(shutil.which("node"), "needs Node.js")
class StarterTests(unittest.TestCase):
    def test_the_first_script_of_the_bundle_can_be_read_by_node(self):
        self.assertEqual(subprocess.run([shutil.which("node"), "--check", str(mac_app.STARTER)], capture_output=True, text=True).stderr, "")


if __name__ == "__main__":
    unittest.main()
