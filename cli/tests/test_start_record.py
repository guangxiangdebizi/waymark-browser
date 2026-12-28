"""What starts a Waymark that is not running goes along with an upgrade in place (#314)."""
from __future__ import annotations

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
if not (REPO / "scripts").is_dir():
    raise unittest.SkipTest("deployment tests require the full repository, not just a Python sdist")
sys.path.insert(0, str(REPO / "scripts"))
import start_record  # noqa: E402

OLD = {"port": 9563, "release": "1" * 64, "commit": "a" * 40, "app_dir": "", "note": "mine"}


class Record(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name).resolve() / ".waymark"
        self.old, self.new = self.home / "releases/0.30.0-old", self.home / "releases/0.38.0-new"
        for app, version in ((self.old, "0.30.0"), (self.new, "0.38.0")):
            app.mkdir(parents=True)
            (app / "package.json").write_text(json.dumps({"version": version}))
        (self.new / "deployment.json").write_text(json.dumps({"new": {"port": 9598, "release": "2" * 64, "commit": "b" * 40, "app_dir": str(self.new)}}))
        self.wheel = self.new / "cli/dist/waymark_browser-0.38.0-py3-none-any.whl"
        self.wheel.parent.mkdir(parents=True)
        self.wheel.write_text("wheel")
        self.install({**OLD, "app_dir": str(self.old)})
        self.ran, self.cli, self.renewed = [], "0.30.0", []
        self.pointer = self.home / "site-packages/waymark_browser/__init__.py"

    def install(self, record):
        (self.home / "install.json").write_text(json.dumps(record))

    def record(self):
        return json.loads((self.home / "install.json").read_text())

    def runner(self, command, root, **_):
        if "pip" in command:
            self.ran.append(command)
            if isinstance(self.pip, Exception):
                raise self.pip
            self.cli = self.pip
            return ""
        if "install-skills" in command:
            self.assertEqual(command[-2:], ["--renew", "--json"])
            return json.dumps({"ok": True, "clients": self.renewed})
        return f"waymark-browser {self.cli}" if "--version" in command else str(self.pointer or "")

    def follow(self, port=9563, pip="0.38.0"):
        self.pip = pip
        return start_record.follow(self.home, port, self.new, "0.38.0", python_exe="python", runner=self.runner)

    def test_both_name_the_new_release_and_the_old_record_is_kept(self):
        self.assertEqual(self.follow(), {"starts": {"from": "0.30.0", "to": "0.38.0"}, "commandLine": {"from": "0.30.0", "to": "0.38.0"}})
        self.assertEqual(self.record(), {"port": 9563, "release": "2" * 64, "commit": "b" * 40, "app_dir": str(self.new), "note": "mine"})
        self.assertEqual(json.loads((self.home / "instances/9563/backups/install-0.30.0.json").read_text()), {**OLD, "app_dir": str(self.old)})
        self.assertEqual(self.ran[0][-1], str(self.wheel))
        self.assertNotIn("--user", self.ran[0], "it stays where it is installed")

    def test_the_copies_of_the_skill_go_along_and_are_named(self):
        self.renewed = [{"client": "codex", "label": "Codex", "status": "updated"}]
        self.assertEqual(self.follow()["skills"], ["Codex"])
        self.assertNotIn("skills", self.follow(pip=OSError("no")) if self.cli == "0.30.0" else {})

    def test_the_upgrade_of_another_instance_leaves_both(self):
        self.assertEqual(self.follow(port=9570), {})
        self.assertEqual((self.record()["app_dir"], self.ran), (str(self.old), []))
        (self.home / "install.json").unlink()
        self.assertEqual(self.follow(), {}, "nothing was recorded here")

    def test_a_folder_nobody_staged_is_recorded_without_the_sums_of_the_old_one(self):
        (self.new / "deployment.json").unlink()
        self.follow()
        self.assertEqual(self.record(), {"port": 9563, "app_dir": str(self.new), "note": "mine"})

    def test_a_newer_command_line_stays(self):
        self.cli = "0.39.0"
        self.assertEqual(self.follow()["commandLine"], {"stays": "0.39.0"})
        self.assertEqual(self.ran, [])

    def test_what_stayed_behind_is_said_and_undoes_nothing(self):
        for pip, words in ((subprocess.CalledProcessError(1, "pip"), ("could not be replaced", f'By hand: "python" -m pip install --no-deps "{self.wheel}"')),
                           ("0.30.0", ("another waymark-browser comes first",))):
            with self.subTest(words[0]):
                self.install({**OLD, "app_dir": str(self.old)})
                self.cli = "0.30.0"
                left = self.follow(pip=pip)["commandLine"]["left"]
                for word in words:
                    self.assertIn(word, left)
                self.assertEqual(self.record()["app_dir"], str(self.new))
        self.pointer = None
        self.assertIn("has no waymark-browser", self.follow()["commandLine"]["left"])
        self.pointer = Path("somewhere")
        self.wheel.unlink()
        self.assertIn("has no wheel", self.follow()["commandLine"]["left"])

    def test_a_record_that_cannot_be_written_undoes_nothing_either(self):
        write = start_record.rollout.write

        def refused(path, data):
            if path.name == "install.json":
                raise PermissionError(13, "Access is denied")
            write(path, data)
        with patch.object(start_record.rollout, "write", refused):
            result = self.follow()
        self.assertEqual((result["starts"]["stays"], result["commandLine"]), ("0.30.0", {"from": "0.30.0", "to": "0.38.0"}), "the instance runs the new release already")
        self.assertRegex(result["starts"]["left"], r"install\.json could not be written \(PermissionError.*start_record\.py\" 9563$")
        self.assertEqual(self.record()["app_dir"], str(self.old))

    def test_by_hand_it_follows_what_runs_on_the_port_and_nothing_else(self):
        self.pip, said = "0.38.0", io.StringIO()
        running = {"version": "0.38.0", "appDir": str(self.new)}
        with patch.object(start_record.rollout, "run", self.runner), patch.object(start_record.follow, "__kwdefaults__", {"python_exe": "python", "runner": self.runner}), contextlib.redirect_stdout(said):
            start_record.main(["9563"], home=self.home, get=lambda port, path: running)
        self.assertEqual(json.loads(said.getvalue())["starts"], {"from": "0.30.0", "to": "0.38.0"})
        self.assertEqual(self.record()["app_dir"], str(self.new))
        with self.assertRaisesRegex(RuntimeError, "not about port 9570, so nothing was changed"):
            start_record.main(["9570"], home=self.home, get=lambda port, path: running)


if __name__ == "__main__":
    unittest.main()
