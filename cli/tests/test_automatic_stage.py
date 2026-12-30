"""Offline preparation for #427: never touch a running copy or trust an incomplete build."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
if not SCRIPTS.is_dir():
    raise unittest.SkipTest("deployment tests require the full repository")
sys.path.insert(0, str(SCRIPTS))
import automatic_stage  # noqa: E402
import rollout_windows as rollout  # noqa: E402
import signed_in_access  # noqa: E402
import staged_release  # noqa: E402

if __package__:
    from .test_staged_release import SOURCE, publish
else:
    from test_staged_release import SOURCE, publish


def lock(version: str, integrity: str) -> str:
    return json.dumps({"packages": {"": {"version": version}, "node_modules/typescript": {"integrity": integrity}}})


class Prepare(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.home = self.root / "home"
        self.old = self.root / "running"
        self.compiler = self.old / "node_modules/typescript/bin/tsc"
        self.compiler.parent.mkdir(parents=True)
        self.compiler.write_text("require('node:fs').mkdirSync('dist');")
        (self.old / "package-lock.json").write_text(lock("9.0.0", "same"))
        self.source = {**SOURCE, "package-lock.json": lock("9.1.0", "same"),
                       "scripts/copy-app-assets.mjs": "import fs from 'node:fs'; fs.writeFileSync('dist/index.js', 'built');",
                       "cli/src/waymark_browser/__init__.py": "",
                       "cli/src/waymark_browser/__main__.py": "print('waymark-browser 9.1.0')"}
        self.archive = publish(self.root / "release", source=self.source)
        network = patch("urllib.request.urlopen", side_effect=AssertionError("must not download while staging"))
        network.start()
        self.addCleanup(network.stop)

    def prepare(self, deps=None):
        return automatic_stage.prepare(self.home, self.archive, [self.old] if deps is None else deps)

    def build(self, command, cwd):
        if "scripts/copy-app-assets.mjs" in command:
            (cwd / "dist").mkdir()
            (cwd / "dist/index.js").write_text("built")
        return "waymark-browser 9.1.0"

    @unittest.skipUnless(shutil.which("node"), "staging runs Node")
    def test_isolated_build_then_reuse_without_running_a_build_again(self):
        incompatible = self.root / "different"
        (incompatible / "node_modules").mkdir(parents=True)
        (incompatible / "package-lock.json").write_text(lock("9.1.0", "different"))
        app = self.prepare([self.root / "absent", incompatible, self.old])
        self.assertEqual(list(self.home.iterdir()), [self.home / "releases"])
        self.assertEqual(list((self.home / "releases").iterdir()), [app])
        self.assertFalse((app / "deployment.json").exists())
        self.assertFalse((app / "node_modules/typescript/bin/tsc").samefile(self.compiler))
        self.assertEqual((app / "dist/index.js").read_text(), "built")
        with patch.object(rollout, "run", side_effect=AssertionError("do not rebuild")):
            self.assertEqual(self.prepare([]), app)

    def test_incompatible_dependencies_or_build_failure_leave_a_clean_retry(self):
        old_lock = self.old / "package-lock.json"
        old_lock.write_text(lock("9.0.0", "different"))
        with patch.object(rollout, "run", side_effect=AssertionError("do not compile")), self.assertRaisesRegex(staged_release.Refused, "matching dependencies"):
            self.prepare()
        self.assertEqual(list((self.home / "releases").iterdir()), [])
        old_lock.write_text(lock("9.0.0", "same"))
        with patch.object(rollout, "run", side_effect=RuntimeError("failed build")), self.assertRaisesRegex(RuntimeError, "failed build"):
            self.prepare()
        self.assertEqual(list((self.home / "releases").iterdir()), [])
        with patch.object(rollout, "run", self.build):
            self.assertTrue(self.prepare().is_dir())

    def install(self, app):
        """As waymark_browser.app.install_packages leaves a release folder."""
        print("added 1 package")
        self.assertEqual((app / "package-lock.json").read_text(), self.source["package-lock.json"], "from the lock file of the release")
        (app / "node_modules/typescript").mkdir(parents=True)

    def test_a_release_with_other_packages_installs_them_from_its_own_lock_file(self):
        """#486: 0.42.1 brought another Electron, and every unattended update ended there."""
        (self.old / "package-lock.json").write_text(lock("9.0.0", "different"))
        with patch.object(rollout, "run", self.build), patch("sys.stdout") as said:
            app = automatic_stage.prepare(self.home, self.archive, [self.old], self.install)
        said.write.assert_not_called()  # the command answers in JSON
        self.assertEqual((self.home / automatic_stage.LOG).read_text().strip(), "added 1 package")
        self.assertTrue((app / "node_modules/typescript").is_dir())
        self.assertFalse((app / "node_modules/typescript/bin").exists(), "nothing of the other release")

    def test_packages_that_a_release_here_has_are_not_fetched_again(self):
        (self.old / "package-lock.json").write_text(lock("9.0.0", "different"))
        earlier = self.home / "releases/8.9.9"
        shutil.copytree(self.old, earlier)
        (earlier / "package-lock.json").write_text(lock("8.9.9", "same"))
        with patch.object(rollout, "run", self.build):
            app = automatic_stage.prepare(self.home, self.archive, [self.old], Mock(side_effect=AssertionError("must not install")))
        self.assertTrue((app / "node_modules/typescript/bin/tsc").is_file())

    def test_without_a_network_nothing_is_left_and_the_reason_is_in_a_file(self):
        (self.old / "package-lock.json").write_text(lock("9.0.0", "different"))

        def offline(app):
            (app / "node_modules").mkdir()
            raise SystemExit("No progress for 60 s: npm ci")
        with patch.object(rollout, "run", side_effect=AssertionError("do not compile")), \
                self.assertRaisesRegex(staged_release.Refused, r"9\.1\.0 needs packages.*updates/packages\.log.*goes on"):
            automatic_stage.prepare(self.home, self.archive, [self.old], offline)
        self.assertEqual(list((self.home / "releases").iterdir()), [])
        self.assertIn("No progress for 60 s", (self.home / automatic_stage.LOG).read_text())
        with patch.object(rollout, "run", self.build):
            self.assertTrue(automatic_stage.prepare(self.home, self.archive, [self.old], self.install).is_dir(), "the next check tries again")

    def test_what_an_interrupted_build_left_is_cleared_away(self):
        left = self.home / "releases/.stage-0123abcd/app/node_modules"
        left.mkdir(parents=True)
        with patch.object(rollout, "run", self.build):
            app = self.prepare()
        self.assertEqual(list((self.home / "releases").iterdir()), [app])

    @unittest.skipUnless(os.name == "nt", "permissions of Windows")
    def test_the_release_has_the_permissions_of_its_folder_and_no_others(self):
        """#460. An owner may read what a protected folder keeps from everybody else, so reading it here proves nothing."""
        said = subprocess.run(["whoami.exe", "/user", "/fo", "csv", "/nh"], capture_output=True, text=True, errors="replace").stdout
        own = re.search(r"S-1-[0-9-]+", said).group()
        (self.home / "releases").mkdir(parents=True)  # which its account may use, as everything below its own folder
        subprocess.run(["icacls", str(self.home / "releases"), "/grant", f"*{own}:(OI)(CI)F"], check=True, capture_output=True)
        with patch.object(rollout, "run", self.build):
            app = self.prepare()
        made = self.home / "releases/made"
        made.mkdir()
        (made / "file").touch()

        def rules(path):
            said = subprocess.run(["icacls", str(path)], capture_output=True, text=True, errors="replace").stdout.replace(str(path), "")
            return re.findall(r"\S.*:\(.*\)", said)
        self.assertEqual(rules(app), rules(made))
        self.assertEqual(rules(app / "package.json"), rules(made / "file"))
        self.assertIsNone(signed_in_access.unreadable([app, app / "dist/index.js"]))
        stranger = (signed_in_access.ADMINISTRATORS, own)
        if signed_in_access.unreadable([self.home], stranger):  # as below a user's own folder
            self.assertEqual(signed_in_access.unreadable([app], stranger), app, "nobody else was let in")

    @unittest.skipUnless(os.name == "nt", "permissions of Windows")
    def test_a_release_that_the_signed_in_account_cannot_read_is_refused_also_a_stage_from_before(self):
        def lock(app):
            # As an elevated process left it: only the system and administrators get in.
            subprocess.run(["icacls", str(app), "/inheritance:r", "/grant:r", "*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F", "/remove", "*S-1-3-4"], check=True, capture_output=True)
            self.addCleanup(subprocess.run, ["icacls", str(app), "/reset", "/T"], capture_output=True)
        with patch.object(rollout, "run", self.build):
            app = self.prepare()
            lock(app)
            with self.assertRaisesRegex(staged_release.Refused, "signed-in account cannot read"):
                self.prepare()
            self.assertTrue(app.is_dir(), "nothing that is there is changed")

    def test_another_archive_for_the_same_version_and_commit_cannot_reuse_a_stage(self):
        with patch.object(rollout, "run", self.build):
            self.prepare()
        self.archive = publish(self.root / "other", source={**self.source, "src/index.ts": "changed"})
        with self.assertRaisesRegex(staged_release.Refused, "not the attested build"):
            self.prepare()

    def test_refuse_broken_cache_instead_of_fetching_or_overwriting_it(self):
        with patch.object(rollout, "run", self.build):
            app = self.prepare()
        (app / "dist/index.js").write_text("another build")
        with self.assertRaisesRegex(staged_release.Refused, "dist/index.js"):
            self.prepare()
        (app / "dist/index.js").write_text("built")
        (app / "node_modules").rename(app / "missing")
        with self.assertRaisesRegex(staged_release.Refused, "dependencies"):
            self.prepare()
        (app / staged_release.KEPT / staged_release.FILES).unlink()
        with self.assertRaisesRegex(staged_release.Refused, "complete local stage"):
            self.prepare()
