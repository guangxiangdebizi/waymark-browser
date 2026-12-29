"""Offline preparation for #427: never touch a running copy or trust an incomplete build."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
if not SCRIPTS.is_dir():
    raise unittest.SkipTest("deployment tests require the full repository")
sys.path.insert(0, str(SCRIPTS))
import automatic_stage  # noqa: E402
import rollout_windows as rollout  # noqa: E402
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
        old_lock.write_text(lock("9.0.0", "same"))
        with patch.object(rollout, "run", side_effect=RuntimeError("failed build")), self.assertRaisesRegex(RuntimeError, "failed build"):
            self.prepare()
        self.assertEqual(list((self.home / "releases").iterdir()), [])
        with patch.object(rollout, "run", self.build):
            self.assertTrue(self.prepare().is_dir())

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
