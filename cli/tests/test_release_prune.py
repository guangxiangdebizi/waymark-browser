"""#89: `rollout_windows.py prune` removes old releases, never one that something needs, and never what a person made."""
from __future__ import annotations

import base64
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
if not (SCRIPTS / "release_prune.py").is_file():
    raise unittest.SkipTest("needs the repository's scripts")
sys.path.insert(0, str(SCRIPTS))
import release_prune as rp  # noqa: E402
import rollout_windows as rollout  # noqa: E402

VERSIONS = ["0.27.0-aaaaaaaaaaaa", "0.28.0-bbbbbbbbbbbb", "0.29.0-cccccccccccc", "0.30.0-dddddddddddd", "0.31.0-eeeeeeeeeeee", "0.32.0-ffffffffffff"]
IDLE = [{"pid": 4, "image": None, "command": None}]


class PruneTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve() / ".waymark"
        before = None
        for n, name in enumerate(VERSIONS):
            app = self.home / "releases" / name
            (app / "node_modules" / "electron").mkdir(parents=True)
            (app / "node_modules" / "electron" / "electron.exe").write_bytes(b"x" * 4000)
            (app / "config").mkdir()
            (app / "config" / "default.json").write_text("{}")
            manifest = {"port": 9600 + n, "commit": name[7:] + "0" * 28, "app_dir": str(app)}
            record = app / "deployment.json"
            record.write_text(json.dumps({"new": manifest, "old": before}))
            os.utime(record, (1_000_000 + n, 1_000_000 + n))
            backup = self.home / "rollbacks" / f"{name[7:]}-{n}"
            backup.mkdir(parents=True)
            (backup / "install.json").write_text(json.dumps(before or {}))
            os.utime(backup, (1_000_000 + n, 1_000_000 + n))
            before = manifest
        self.install(VERSIONS[-1])

    def install(self, name):
        n = VERSIONS.index(name)
        (self.home / "install.json").write_text(json.dumps({"port": 9600 + n, "commit": name[7:] + "0" * 28, "app_dir": str(self.home / "releases" / name)}))

    def test_a_build_that_was_interrupted_is_no_release(self):
        """It is always the newest folder, so two of them pushed the two newest releases out."""
        for name in (".stage-aaaa1111", ".stage-bbbb2222"):
            (self.home / "releases" / name / "app").mkdir(parents=True)
            (self.home / "releases" / name / "app/file").write_text("x" * 10)
        (self.home / "install.json").unlink()
        self.assertEqual([item["folder"] for item in self.prune(dry_run=True)["removed"]][:2], ["releases/.stage-aaaa1111", "releases/.stage-bbbb2222"])
        result = self.prune()
        self.assertEqual(self.left(), VERSIONS[-2:])
        self.assertEqual(result["failed"], [])

    def prune(self, keep=2, processes=lambda: IDLE, answering=lambda port: None, **more):
        return rp.prune(self.home, keep, processes=processes, answering=answering, **more)

    def left(self, kind="releases"):
        return sorted(item.name for item in (self.home / kind).iterdir())

    def test_the_newest_stay_and_older_ones_go_from_both_folders(self):
        result = self.prune()
        self.assertEqual(self.left(), VERSIONS[-2:])
        self.assertEqual(self.left("rollbacks"), [f"{name[7:]}-{n}" for n, name in enumerate(VERSIONS)][-2:])
        self.assertEqual(len(result["removed"]), 8)
        self.assertGreater(result["freedBytes"], 4 * 4000)
        self.assertEqual(self.prune()["removed"], [], "a second run finds nothing to do")

    def test_the_installed_release_and_the_one_it_can_go_back_to_stay_however_old(self):
        self.install(VERSIONS[2])
        result = self.prune(keep=1)
        self.assertEqual(self.left(), [VERSIONS[1], VERSIONS[2], VERSIONS[-1]])
        why = {item["folder"]: item["why"] for item in result["kept"]}
        self.assertEqual(why[f"releases/{VERSIONS[2]}"], "it is the installed release")
        self.assertIn("rolled back", why[f"releases/{VERSIONS[1]}"])
        self.assertIn(f"{VERSIONS[2][7:]}-2", self.left("rollbacks"), "and the record of its installation")

    def test_a_release_that_a_waymark_answers_from_stays(self):
        self.prune(keep=1, answering=lambda port: str(self.home / "releases" / VERSIONS[0]) if port == 9600 else None)
        self.assertIn(VERSIONS[0], self.left())

    def test_every_port_that_was_ever_given_is_asked(self):
        asked = []
        (self.home / "instances" / "9564").mkdir(parents=True)
        self.prune(answering=lambda port: asked.append(port), routed=[9700])
        self.assertEqual(sorted(asked), [9564, *range(9600, 9606), 9700])

    def test_a_release_that_any_process_runs_from_stays(self):
        exe = str(self.home / "releases" / VERSIONS[1] / "node_modules/electron/electron.exe").upper().replace("/", "\\")
        self.prune(processes=lambda: [{"pid": 7, "image": exe, "command": None}, {"pid": 8, "image": "C:/node.exe", "command": f'node "{self.home / "releases" / VERSIONS[0]}/dist/index.js"'}])
        self.assertEqual(self.left(), [*VERSIONS[:2], *VERSIONS[-2:]])

    def test_nothing_goes_when_windows_does_not_list_the_processes(self):
        def unknown():
            raise RuntimeError("Windows did not list the running processes")
        with self.assertRaisesRegex(RuntimeError, "did not list"):
            self.prune(processes=unknown)
        self.assertEqual(self.left(), VERSIONS)

    def test_nothing_goes_when_a_file_that_says_what_is_in_use_cannot_be_read(self):
        (self.home / "install.json").write_text("{ half")
        with self.assertRaisesRegex(RuntimeError, "nothing was removed"):
            self.prune()
        self.assertEqual(self.left(), VERSIONS)

    def test_a_stopped_instance_that_starts_from_a_release_keeps_it(self):
        own = self.home / "instances" / "9564"
        own.mkdir(parents=True)
        (own / "launch.cmd").write_text(f'@echo off\r\ncd /d "{self.home / "releases" / VERSIONS[0]}"\r\n')
        self.prune()
        self.assertEqual(self.left(), [VERSIONS[0], *VERSIONS[-2:]])

    def test_a_start_script_that_somebody_wrote_keeps_its_release(self):
        """Beside launch.cmd, in a scheduled task or behind a shortcut: each would start nothing any more."""
        own, elsewhere = self.home / "instances" / "9564", self.home.parent / "my scripts"
        own.mkdir(parents=True)
        elsewhere.mkdir()
        (own / "launch-now.cmd").write_text(f'cd /d "{self.home / "releases" / VERSIONS[0]}"\r\n')
        (elsewhere / "morning.cmd").write_text(f'start {self.home / "releases" / VERSIONS[1]}\\dist\\index.js\r\n')
        (self.home / "service.json").write_text(json.dumps({"targets": [{"port": 9602, "app_dir": str(self.home / "releases" / VERSIONS[2])}]}))
        task = f'cmd.exe /c "{elsewhere / "morning.cmd"}" C:\\Windows'
        why = {item["folder"]: item["why"] for item in self.prune(keep=1, starters=lambda: [task, "C:/other.exe"])["kept"]}
        self.assertEqual(self.left(), [*VERSIONS[:3], *VERSIONS[-2:]])
        self.assertIn("instance 9564 starts from it", why[f"releases/{VERSIONS[0]}"])
        self.assertIn("a scheduled task", why[f"releases/{VERSIONS[1]}"])
        self.assertIn("service.json", why[f"releases/{VERSIONS[2]}"])

        def unknown():
            raise RuntimeError("Windows did not list its scheduled tasks")
        with self.assertRaisesRegex(RuntimeError, "did not list"):
            self.prune(keep=1, starters=unknown)

    def test_the_release_that_an_instance_ran_before_its_last_update_stays(self):
        for copy in ("0.27.0-20261220-101010", "0.29.0-20261222-101010", "0.28.0-external-20261229-101010"):
            (self.home / "instances/9564/backups" / copy).mkdir(parents=True)
        why = {item["folder"]: item["why"] for item in self.prune()["kept"]}
        self.assertEqual(self.left(), [VERSIONS[2], *VERSIONS[-2:]])
        self.assertIn("instance 9564 ran it before its last update", why[f"releases/{VERSIONS[2]}"])

    def test_a_folder_that_no_update_named_is_somebodys_own(self):
        for name in ("releases/before the move", "rollbacks/install.json.bak_0200"):
            (self.home / name / "mine").mkdir(parents=True)
        self.prune(keep=1)
        self.assertEqual(self.left(), [*VERSIONS[-2:], "before the move"], "and it does not take the place of a release")
        self.assertIn("install.json.bak_0200", self.left("rollbacks"))

    def test_the_command_line_in_use_keeps_its_release(self):
        pointer = self.home / "pointer.py"
        pointer.write_text("__path__ = [" + ascii(str(self.home / "releases" / VERSIONS[1] / "cli/src/waymark_browser")) + "]\n")
        inside = self.home / "releases" / VERSIONS[2] / "venv/Lib/site-packages/waymark_browser/__init__.py"
        inside.parent.mkdir(parents=True)
        inside.touch()
        self.prune(pointers=[pointer, None, self.home / "none.py", inside])
        self.assertIn(VERSIONS[1], self.left())
        self.assertIn(VERSIONS[2], self.left(), "it lies in the release itself")

    def test_sign_ins_and_evidence_in_an_old_release_stay_when_its_program_goes(self):
        app = self.home / "releases" / VERSIONS[0]
        (app / "data" / "electron-profile" / "Network").mkdir(parents=True)
        (app / "data" / "electron-profile" / "Network" / "Cookies").write_text("signed in")
        (app / "config" / "local.json").write_text('{"mine": 1}')
        (app / "rollout.json").write_text("{}")
        plan = self.prune(dry_run=True)
        self.assertEqual(self.left(), VERSIONS, "a dry run changes nothing")
        done = self.prune()
        self.assertEqual(plan["removed"], done["removed"])
        self.assertEqual(sorted(str(item.relative_to(app)).replace("\\", "/") for item in app.rglob("*") if item.is_file()),
                         ["config/local.json", "data/electron-profile/Network/Cookies", "rollout.json"])
        self.assertIn("stays: data", rp.report(done))
        self.assertEqual(self.prune()["removed"], [], "what is left of it is not a release any more")

    def test_an_interrupted_run_is_finished_by_the_next_without_losing_data(self):
        app = self.home / "releases" / VERSIONS[0]
        (app / "data").mkdir()
        (app / "data" / "settings.json").write_text("mine")
        with patch.object(rp.shutil, "rmtree", side_effect=OSError("held by a scanner")):
            self.assertEqual(len(self.prune()["failed"]), 8)
        self.assertEqual((app / "data" / "settings.json").read_text(), "mine")
        os.replace(app / "data", app.with_name(rp.ASIDE + app.name) / "data")  # as if it had ended between the two steps
        app.rmdir()
        self.prune()
        self.assertEqual((app / "data" / "settings.json").read_text(), "mine")
        self.assertEqual(self.left(), [VERSIONS[0], *VERSIONS[-2:]])

    def test_a_folder_that_windows_does_not_let_go_is_reported_and_stays_whole(self):
        real = os.replace

        def held(source, target):
            if VERSIONS[0] in str(source):
                raise PermissionError(5, "Access is denied")
            real(source, target)
        with patch.object(rp.os, "replace", side_effect=held):
            result = self.prune()
        self.assertEqual([item["folder"] for item in result["failed"]], [f"releases/{VERSIONS[0]}"])
        self.assertTrue((self.home / "releases" / VERSIONS[0] / "node_modules/electron/electron.exe").is_file())
        self.assertIn("NOT removed", rp.report(result))

    @unittest.skipIf(os.name == "nt", "links need rights on Windows")
    def test_a_link_among_the_releases_is_left_alone(self):
        outside = self.home / "elsewhere"
        outside.mkdir()
        (outside / "file").write_text("kept")
        (self.home / "releases" / "0.1.0-linked").symlink_to(outside)
        self.prune()
        self.assertEqual((outside / "file").read_text(), "kept")
        self.assertTrue((self.home / "releases" / "0.1.0-linked").is_symlink())

    def test_a_name_that_only_begins_the_same_is_another_folder(self):
        self.assertTrue(rp._names(Path("/x/0.31.0-ab"), rp._flat("cd /X/0.31.0-ab/dist")))
        self.assertFalse(rp._names(Path("/x/0.31.0-ab"), rp._flat("cd /x/0.31.0-abc/dist")))

    def test_the_command_takes_the_lock_and_needs_no_release_identity(self):
        order = []

        @contextlib.contextmanager
        def lock(home):
            order.append("locked")
            yield
        with contextlib.redirect_stdout(io.StringIO()) as out, patch.object(rollout, "appdir_on", return_value=None), patch.object(rollout.windows_process, "starters", return_value=[]):
            code = rollout.prune(["--keep", "3", "--dry-run"], home=self.home, lock=lock, processes=lambda: order.append("listed") or IDLE)
        self.assertEqual((code, order), (0, ["locked", "listed"]))
        self.assertIn("would remove releases/" + VERSIONS[0], out.getvalue())
        self.assertEqual(self.left(), VERSIONS)
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(RuntimeError):
            rollout.prune(["--keep", "0"], home=self.home, lock=lock, processes=lambda: IDLE)


class RunningProcessesTests(unittest.TestCase):
    def answer(self, value, code=0):
        return lambda *args, **kwargs: SimpleNamespace(returncode=code, stdout=base64.b64encode(json.dumps(value).encode()))

    def test_no_answer_is_not_the_same_as_no_scheduled_task(self):
        self.assertEqual(rollout.windows_process.starters(runner=self.answer(["C:\\Ünder\\a.cmd"])), ["C:\\Ünder\\a.cmd"])
        for bad in (self.answer(["x"], 1), self.answer(None), lambda *a, **k: (_ for _ in ()).throw(OSError("no powershell"))):
            with self.assertRaises(RuntimeError):
                rollout.windows_process.starters(runner=bad)

    @unittest.skipUnless(os.name == "nt", "Windows")
    def test_windows_answers_with_the_command_lines_of_its_tasks(self):
        found = rollout.windows_process.starters()
        self.assertTrue(any("system32" in text.casefold() for text in found), found[:3])

    def test_no_answer_is_not_the_same_as_no_process(self):
        listed = [{"pid": 4, "image": None, "command": None}, {"pid": 9, "image": "C:\\Ünder\\node.exe", "command": "node"}]
        self.assertEqual(rollout.windows_process.running(runner=self.answer(listed)), listed)
        for bad in (self.answer(listed, 1), self.answer([]), self.answer(None), lambda *a, **k: (_ for _ in ()).throw(OSError("no powershell"))):
            with self.assertRaises(RuntimeError):
                rollout.windows_process.running(runner=bad)


if __name__ == "__main__":
    unittest.main()
