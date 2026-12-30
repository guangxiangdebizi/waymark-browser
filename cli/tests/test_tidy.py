"""#482: old versions and the backups of updates go when a person says so, never one that something needs or that a person made."""
from __future__ import annotations

import contextlib
import io
import json
import os
from pathlib import Path
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
if not (SCRIPTS / "old_copies.py").is_file():
    raise unittest.SkipTest("needs the repository's scripts")
sys.path.insert(0, str(SCRIPTS))
import old_copies as old  # noqa: E402
from waymark_browser import auto_update, cli, instance_files, tidy  # noqa: E402
from waymark_browser.client import WaymarkError  # noqa: E402

try:
    from ._hermetic import use_temporary_home
except ImportError:
    from _hermetic import use_temporary_home

NOTHING = {"processes": lambda: [{"pid": 4, "image": None, "command": None}], "starters": lambda: [], "answering": lambda port: None, "pointers": [], "routed": []}
RELEASES = [f"0.{n}.0-auto-{n:012x}" for n in range(30, 36)]
COPIES = [f"0.{n}.0-202612{n - 10}-101010" for n in range(30, 35)]
OWN = ["0.31.0-external-20261221-101010", "before-the-move", "install-0.31.0.json"]


class Home(unittest.TestCase):
    def setUp(self):
        self.home = use_temporary_home(self).resolve()
        for n, name in enumerate(RELEASES):
            app = self.home / "releases" / name
            app.mkdir(parents=True)
            (app / "electron.exe").write_bytes(b"x" * 1000)
            os.utime(app, (1_000_000 + n, 1_000_000 + n))
        for port in (9510, 9520):
            backups = self.home / "instances" / str(port) / "backups"
            for name in [*COPIES, *OWN]:
                (backups / name).mkdir(parents=True)
                (backups / name / "Cookies").write_bytes(b"y" * 100)
            (backups.parent / "launch.cmd").write_text(f'cd /d "{self.home / "releases" / RELEASES[-1]}"')
        known = patch.object(old.rollout, "in_use", return_value=NOTHING)
        known.start()
        self.addCleanup(known.stop)

    def left(self, port=9510):
        return sorted(item.name for item in (self.home / "instances" / str(port) / "backups").iterdir())


class Copies(Home):
    def test_the_newest_copies_of_each_instance_stay_and_those_a_person_made(self):
        plan = old.tidy(self.home, old.PROPOSED, dry_run=True)
        self.assertEqual(self.left(), sorted([*COPIES, *OWN]), "nothing goes before somebody says so")
        done = old.tidy(self.home, old.PROPOSED)
        self.assertEqual(plan["removed"], done["removed"])
        for port in (9510, 9520):
            self.assertEqual(self.left(port), sorted([*COPIES[-3:], *OWN]))
        self.assertEqual(sorted(item.name for item in (self.home / "releases").iterdir()), RELEASES[-2:])
        self.assertEqual(done["freedBytes"], 4 * 1000 + 4 * 100)
        self.assertEqual(old.tidy(self.home, old.PROPOSED)["removed"], [])

    def test_the_copies_of_an_instance_whose_last_update_failed_stay(self):
        (self.home / "updates").mkdir()
        (self.home / "updates/status.json").write_text(json.dumps({"schema": 1, "held": "v0.35.0", "port": 9510}))
        old.tidy(self.home, old.PROPOSED)
        self.assertEqual((self.left(), self.left(9520)), (sorted([*COPIES, *OWN]), sorted([*COPIES[-3:], *OWN])))

    def test_what_was_not_shown_stays(self):
        result = old.tidy(self.home, old.PROPOSED, only={f"releases/{RELEASES[0]}", f"instances/9510/backups/{COPIES[0]}"})
        self.assertEqual([item["folder"] for item in result["removed"]], [f"releases/{RELEASES[0]}", f"instances/9510/backups/{COPIES[0]}"])
        self.assertIn("not in the list", {item["folder"]: item["why"] for item in result["kept"]}[f"releases/{RELEASES[1]}"])

    def test_a_copy_that_is_open_stays_whole_and_half_a_one_is_finished_the_next_time(self):
        real, held = os.replace, self.home / "instances/9510/backups" / COPIES[0]

        def replace(source, target):
            if Path(source) == held:
                raise PermissionError(5, "Access is denied")
            real(source, target)
        with patch.object(old.os, "replace", side_effect=replace):
            result = old.tidy(self.home, old.PROPOSED)
        self.assertEqual([item["folder"] for item in result["failed"]], [f"instances/9510/backups/{COPIES[0]}"])
        self.assertTrue((held / "Cookies").is_file())
        held.rename(held.with_name(".pruning-" + held.name))  # as if it had ended between the two steps
        old.tidy(self.home, old.PROPOSED)
        self.assertEqual(self.left(), sorted([*COPIES[-3:], *OWN]))

    def test_nothing_happens_by_itself_until_a_person_turns_it_on(self):
        self.assertIsNone(old.after_update(self.home))
        self.assertEqual(len(self.left()), 8)
        for broken in ({}, {"releases": 0, "backups": 3}, {"releases": 2}, 5):
            old.set_always(self.home, broken)
            self.assertIsNone(old.after_update(self.home), broken)
        old.set_always(self.home, {"releases": 3, "backups": 1})
        self.assertEqual(old.after_update(self.home)["removed"], 3 + 2 * 4)
        self.assertEqual(self.left(), sorted([COPIES[-1], *OWN]))
        self.assertEqual(old.settings(self.home)["last"]["failed"], [])

    def test_an_update_that_succeeded_is_not_undone_by_what_comes_after_it(self):
        old.set_always(self.home, old.PROPOSED)

        def unknown():
            raise RuntimeError("Windows did not list the running processes")
        self.assertIn("did not list", old.after_update(self.home, processes=unknown)["reason"])
        self.assertEqual((len(self.left()), len(list((self.home / "releases").iterdir()))), (8, 6))


class Command(Home):
    def waymark(self, *words):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main([*words])
        return code, out.getvalue()

    def test_it_says_first_what_goes_and_how_much_it_frees(self):
        code, text = self.waymark("tidy")
        self.assertEqual(code, 0)
        for words in (f"would go  releases/{RELEASES[0]}", f"stays     releases/{RELEASES[-1]}: instance 9510 starts from it",
                      "4 old versions and 4 backups of updates would go", "waymark tidy --yes --always", "Nothing was removed"):
            self.assertIn(words, text)
        self.assertEqual(len(self.left()), 8)
        code, text = self.waymark("tidy", "--yes", "--keep-backups", "4")
        self.assertIn("4 old versions and 2 backups of updates went", text)
        self.assertEqual(self.left(), sorted([*COPIES[-4:], *OWN]))

    def test_turning_it_on_and_off_is_remembered(self):
        found = json.loads(self.waymark("--json", "tidy", "--always", "--keep-releases", "4")[1])["copies"]
        self.assertEqual((found["always"], found["dryRun"], len(self.left())), ({"releases": 4, "backups": 3}, True, 8))
        self.assertEqual(json.loads(self.waymark("--json", "tidy")[1])["copies"]["keep"], {"releases": 4, "backups": 3})
        with patch.object(old, "tidy", side_effect=AssertionError("the console has a list of its own")):
            self.assertIsNone(json.loads(self.waymark("--json", "tidy", "--no-list", "--never")[1])["copies"]["always"])

    def test_an_update_under_way_is_not_disturbed(self):
        """Nor does somebody who only looks take the lock: the updater would come back six hours later."""
        from waymark_browser import run_files
        lock = run_files.Lock(self.home / "update.lock")
        self.assertTrue(lock.take())
        self.addCleanup(lock.free)
        (self.home / "releases/.stage-1234/app").mkdir(parents=True)
        self.assertNotIn(".stage-", self.waymark("tidy")[1])
        with contextlib.redirect_stderr(io.StringIO()) as said:
            code, _ = self.waymark("tidy", "--yes")
        self.assertNotEqual(code, 0)
        self.assertIn("An update of Waymark is under way", said.getvalue())
        self.assertEqual(len(self.left()), 8)

    def test_a_computer_without_updates_says_so_and_history_is_asked_of_the_waymark_that_runs(self):
        for name in ("releases", "instances"):
            instance_files.remove_tree(self.home / name)
        asked = []
        client = SimpleNamespace(api=lambda path, body=None: asked.append((path, body)) or {"dryRun": True, "parts": [{"kind": "runs", "count": 1200, "bytes": 3 * 1024 ** 2}, {"kind": "tasks", "count": 0, "bytes": 0}]})
        said = []
        with patch.object(auto_update, "_engine", side_effect=AssertionError("no need for it")):
            code = tidy.run(cli.build_parser().parse_args(["tidy", "--days", "90"]), client, False, lambda text, _: said.append(text))
        self.assertEqual((code, asked), (0, [("storage/cleanup", {"olderThanDays": 90, "dryRun": True})]))
        for words in ("No old versions", "older than 90 days", "would go  1,200 runs of schedules  3 MB", "--yes frees 3 MB"):
            self.assertIn(words, said[0])
        with self.assertRaises(WaymarkError):
            tidy.run(cli.build_parser().parse_args(["tidy", "--days", "0"]), client, False, print)

    def test_the_doctor_says_what_there_is(self):
        client = SimpleNamespace(api=lambda path: {"counting": False, "totalBytes": 5 * 1024 ** 3})
        name, text, ok = tidy.doctor_row(self.home, client, True)
        self.assertEqual((name, ok), ("Disk space", True))
        self.assertRegex(text, r"^6 versions take 0 MB, 10 backups of updates take 0 MB, the history of the Waymark that runs takes 5\.0 GB\. `waymark tidy`")


if __name__ == "__main__":
    unittest.main()
