"""Updates take the checksum from what a release published, and a missing or wrong one refuses them (#49)."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
if not (REPO / "scripts").is_dir():
    raise unittest.SkipTest("deployment tests require the full repository, not just a Python sdist")
sys.path.insert(0, str(REPO / "scripts"))
import rollout_windows as rollout  # noqa: E402
import staged_release  # noqa: E402

COMMIT = "c" * 40
SOURCE = {"package.json": json.dumps({"name": "waymark-browser", "version": "9.1.0"}), "src/index.ts": "export {};\n", "cli/dist/waymark_browser-9.1.0-py3-none-any.whl": "wheel"}


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def publish(folder: Path, version: str = "9.1.0", source: dict | None = None) -> Path:
    """The files of a release, as scripts/release_archive.py writes them."""
    folder.mkdir(parents=True)
    archive = folder / f"waymark-{version}.zip"
    with zipfile.ZipFile(archive, "w") as bundle:
        for name, text in (source or SOURCE).items():
            bundle.writestr(name, text)
    item = {"name": archive.name, "kind": "source", "platform": "any", "arch": "any", "size": archive.stat().st_size, "sha256": digest(archive.read_bytes())}
    raw = json.dumps({"schema": 1, "version": version, "tag": f"v{version}", "commit": COMMIT, "artifacts": [item]}).encode()
    (folder / staged_release.MANIFEST).write_bytes(raw)
    (folder / staged_release.SUMS).write_text(f"{item['sha256']}  {archive.name}\n{digest(raw)}  {staged_release.MANIFEST}\n")
    return archive


class Case(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-staged-")).resolve()
        self.addCleanup(shutil.rmtree, self.temp, True)
        self.archive = publish(self.temp / "release")
        self.app = self.temp / ".waymark" / "releases" / f"9.1.0-{COMMIT[:12]}"
        with zipfile.ZipFile(self.archive) as bundle:
            bundle.extractall(self.app)
        (self.app / "dist").mkdir()
        (self.app / "dist" / "index.js").write_text("built")

    def refused(self, pattern: str, *args, **options):
        with self.assertRaisesRegex(staged_release.Refused, pattern):
            staged_release.check(self.app, *args, **options)


class Check(Case):
    def test_a_folder_as_published_passes_with_and_without_the_files_kept_at_staging(self):
        asked = []
        found = staged_release.check(self.app, fetch=lambda tag, folder: asked.append(tag) or self.archive)
        self.assertEqual((found["tag"], found["commit"], found["files"], asked), ("v9.1.0", COMMIT, 3, ["v9.1.0"]))
        staged_release.keep(self.archive, self.app)
        found = staged_release.check(self.app, fetch=lambda *_: self.fail("the kept files are enough"))
        self.assertEqual((found["sha256"], found["files"]), (digest(self.archive.read_bytes()), 4), "what it built is compared as well")
        self.assertEqual(staged_release.check(self.app, self.temp / "release")["files"], 3)

    def test_one_changed_missing_or_half_written_file_is_named(self):
        staged_release.keep(self.archive, self.app)
        for name in ("src/index.ts", "dist/index.js", "cli/dist/waymark_browser-9.1.0-py3-none-any.whl"):
            with self.subTest(name):
                before = (self.app / name).read_bytes()
                (self.app / name).write_bytes(before[:-1])
                self.refused(f"1 of 4 files .* not as published, the first: {name}")
                (self.app / name).unlink()
                self.refused(f"the first: {name}")
                (self.app / name).write_bytes(before)
        staged_release.check(self.app)

    def test_one_changed_byte_in_the_kept_files_is_a_refusal(self):
        staged_release.keep(self.archive, self.app)
        for name in (staged_release.SUMS, staged_release.MANIFEST):
            path = self.app / staged_release.KEPT / name
            before = path.read_bytes()
            for at in (5, len(before) // 2, len(before) - 10):
                with self.subTest(name=name, at=at):
                    path.write_bytes(before[:at] + bytes([before[at] ^ 1]) + before[at + 1:])
                    self.refused("does not match|not a valid|unknown format|not JSON|do not list|cannot be read|another hash|describes")
            path.unlink()
            self.refused(f"has no {name}, so nothing published vouches")
            path.write_bytes(before)
        listed = self.app / staged_release.KEPT / staged_release.FILES
        listed.write_text(json.dumps({"sha256": "0" * 64, "archive": {"package.json": "x"}}))
        self.refused("belongs to another archive")

    def test_a_release_that_cannot_be_asked_or_was_published_without_sums_is_a_refusal(self):
        def offline(url, timeout=None):
            raise urllib.error.URLError("no route")

        def without_sums(url, timeout=None):
            raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)
        with patch("urllib.request.urlopen", offline):
            self.refused("Could not download .*SHA256SUMS.txt.* For a release that is not public")
        with patch("urllib.request.urlopen", without_sums):
            self.refused("v9.1.0 cannot be verified")

    def test_a_folder_of_another_version_or_another_build_is_a_refusal(self):
        self.refused("holds 9.1.0, the published files describe 9.0.9", publish(self.temp / "other", "9.0.9").parent)
        rollout.write(self.app / "deployment.json", {"new": {"release": "0" * 64, "commit": COMMIT}})
        self.refused("staged from another build than the published v9.1.0", self.temp / "release")


class Rollout(Case):
    def options(self, **more) -> SimpleNamespace:
        return SimpleNamespace(**{**dict(action="stage", tag=None, version=None, commit=None, sha256=None, archive=None, deps=self.temp, port=9600, mode="server", allow_unverified=False), **more})

    def resolve(self, **more) -> SimpleNamespace:
        opts = self.options(**more)
        rollout.resolve(opts, self.temp, self.temp / ".waymark", fetch=lambda tag, folder: self.archive)
        return opts

    def test_the_identity_comes_from_the_release_and_not_from_the_command_line(self):
        sha = digest(self.archive.read_bytes())
        for given in ({"tag": "v9.1.0"}, {"archive": self.archive}, {"archive": self.archive, "commit": COMMIT[:12], "sha256": sha, "version": "9.1.0"}):
            opts = self.resolve(**given)
            self.assertEqual((opts.version, opts.commit, opts.sha256, opts.archive), ("9.1.0", COMMIT, sha, self.archive))
        for wrong in ({"version": "9.1.1"}, {"commit": "d" * 40}, {"sha256": "d" * 64}):
            with self.assertRaisesRegex(RuntimeError, "is not what the release says"):
                self.resolve(archive=self.archive, **wrong)
        with self.assertRaisesRegex(RuntimeError, "either --tag"):
            self.resolve()

    def test_an_archive_without_sums_needs_the_persons_word_and_a_changed_one_is_never_taken(self):
        alone = self.temp / "alone" / self.archive.name
        alone.parent.mkdir()
        shutil.copyfile(self.archive, alone)
        given = {"archive": alone, "version": "9.1.0", "commit": COMMIT, "sha256": digest(alone.read_bytes())}
        with self.assertRaisesRegex(staged_release.Refused, "no SHA256SUMS.txt"):
            self.resolve(**given)
        self.assertEqual(self.resolve(**given, allow_unverified=True).commit, COMMIT)
        self.archive.write_bytes(self.archive.read_bytes() + b"x")
        for allow in (False, True):
            with self.assertRaisesRegex(staged_release.Refused, "is not the waymark-9.1.0.zip that SHA256SUMS.txt lists"):
                self.resolve(archive=self.archive, allow_unverified=allow)

    def test_the_later_steps_find_the_staged_release_by_its_tag(self):
        new = {"port": 9600, "release": "b" * 64, "commit": COMMIT, "app_dir": str(self.app)}
        rollout.write(self.app / "deployment.json", {"new": new, "version": "9.1.0"})
        opts = self.resolve(action="admit", tag="v9.1.0")
        self.assertEqual((opts.version, opts.commit, opts.sha256), ("9.1.0", COMMIT, "b" * 64))
        with self.assertRaisesRegex(RuntimeError, "0 releases 9.1.0 are staged for port 9601"):
            self.resolve(action="admit", tag="v9.1.0", port=9601)
        other = self.app.with_name("9.1.0-" + "d" * 12)
        other.mkdir()
        rollout.write(other / "deployment.json", {"new": {**new, "commit": "d" * 40}, "version": "9.1.0"})
        with self.assertRaisesRegex(RuntimeError, "2 releases 9.1.0 .* --commit"):
            self.resolve(action="admit", tag="v9.1.0")
        self.assertEqual(self.resolve(action="admit", tag="v9.1.0", commit="d" * 12).commit, "d" * 40)

    def test_a_stage_that_was_interrupted_is_done_again(self):
        """It left a folder with the name of the release, and every later try stopped at "inspect before retrying"."""
        packages = {"": {"version": "1"}}
        with self.assertRaisesRegex(OSError, "No space left"):
            self.staged("first", packages, packages, fails=True)
        self.assertEqual(list(self.app.parent.iterdir()), [])
        (self.app.parent / ".stage-0123abcd/app").mkdir(parents=True)  # the computer went off
        release = self.staged("again", packages, packages)
        self.assertEqual(list(self.app.parent.iterdir()), [release.app])
        self.assertEqual(staged_release.check(release.app)["files"], 5)

    def staged(self, name: str, new: dict, old: dict, fails=False) -> rollout.Release:
        """The release with the lockfile `new`, staged with the packages of an installation that has `old`."""
        shutil.rmtree(self.app, ignore_errors=True)
        deps = self.temp / name / "deps"
        (deps / "node_modules").mkdir(parents=True)
        archive = publish(self.temp / name / "release", source={**SOURCE, "package-lock.json": json.dumps({"packages": new})})
        rollout.write(deps / "package-lock.json", {"packages": old})
        rollout.write(deps / "package.json", {"version": "9.0.0"})
        opts = self.resolve(archive=archive)
        with patch.object(Path, "home", return_value=self.temp):
            release = rollout.Release(opts)

        def build(command, cwd, **_):
            if "copy-app-assets" in str(command):
                (cwd / "dist").mkdir()
                (cwd / "dist" / "index.js").write_text("built")
                self.assertFalse(release.app.exists(), "what has the name of a release is whole")
                if fails:
                    raise OSError(28, "No space left on device")
            return "waymark-browser 9.1.0"
        with patch.object(release, "preflight", return_value={"port": 1, "app_dir": str(deps)}), patch.object(rollout, "run", build):
            release.stage(opts.archive, deps)
        return release

    def test_staging_keeps_what_was_published_and_starting_compares_it(self):
        release = self.staged("again", {"": {"version": "1"}}, {"": {"version": "1"}})
        self.assertTrue(rollout.read(release.record)["verified"])
        self.assertEqual(staged_release.check(release.app)["files"], 5)
        (release.app / "dist" / "index.js").write_text("edited")
        with patch.object(release, "preflight", return_value=rollout.read(release.record)["old"]), self.assertRaisesRegex(staged_release.Refused, "dist/index.js"):
            release.start(launcher=lambda *a, **k: self.fail("it must not start"))

    def test_packages_are_taken_from_a_release_that_has_the_same_ones_whatever_it_says_about_itself(self):
        yaml, zod = {"version": "2.8.1", "integrity": "sha512-y"}, {"version": "4.0.0", "integrity": "sha512-z"}
        own = {"version": "9.0.0", "engines": {"node": ">=22"}, "license": "MIT", "dependencies": {"yaml": "^2.8.0"}}
        said = {"version": "9.1.0", "engines": {"node": ">=22.13"}, "license": "Apache-2.0", "dependencies": {"yaml": "^2.8.1"}}
        self.assertTrue(self.staged("same", {"": said, "node_modules/yaml": yaml}, {"": own, "node_modules/yaml": yaml}).record.exists())
        has = {"node_modules/yaml": yaml}
        for name, new, old, named in (("changed", {"node_modules/yaml": {**yaml, "version": "2.9.0"}}, has, "yaml"), ("rebuilt", {"node_modules/yaml": {**yaml, "integrity": "sha512-other"}}, has, "yaml"),
                                      ("added", {**has, "node_modules/zod": zod}, has, "zod"), ("gone", has, {**has, "node_modules/zod": zod}, "zod")):
            with self.subTest(name), self.assertRaisesRegex(RuntimeError, f"has other packages than 9.1.0 needs: node_modules/{named}"):
                self.staged(name, {"": own, **new}, {"": own, **old})


class Scripts(Case):
    """The updaters as they are run, in a home folder of their own."""

    def run_script(self, name: str, *words) -> subprocess.CompletedProcess:
        env = {**os.environ, "HOME": str(self.temp), "USERPROFILE": str(self.temp), "APPDATA": str(self.temp / "AppData"), "CODEX_HOME": "", "PYTHONUTF8": "1", "HTTPS_PROXY": "http://127.0.0.1:9", "https_proxy": "http://127.0.0.1:9"}
        env.pop("WAYMARK_HOME", None)
        return subprocess.run([sys.executable, str(REPO / "scripts" / name), *map(str, words)], env=env, capture_output=True, text=True, encoding="utf-8", timeout=120)

    def test_the_fleet_updater_refuses_before_it_looks_at_any_instance(self):
        staged_release.keep(self.archive, self.app)
        done = self.run_script("update_fleet.py", "--to", self.app)
        self.assertEqual(done.returncode, 0, done.stderr)
        (self.app / "src" / "index.ts").write_text("edited")
        for extra in ([], ["--apply"]):
            done = self.run_script("update_fleet.py", "--to", self.app, *extra)
            self.assertEqual(done.returncode, 1)
            self.assertIn("Nothing was changed: 1 of 4 files", done.stderr)
            self.assertIn("--allow-unverified", done.stderr)
            self.assertEqual(done.stdout, "")
        self.assertEqual(self.run_script("update_fleet.py", "--to", self.app, "--allow-unverified").returncode, 0)
        shutil.rmtree(self.app / staged_release.KEPT)  # staged by an older script; the release cannot be reached here
        done = self.run_script("update_fleet.py", "--to", self.app)
        self.assertEqual((done.returncode, "Could not download" in done.stderr, "--published DIR" in done.stderr), (1, True, True), done.stderr)

    @unittest.skipUnless(os.name == "nt", "upgrades one Windows instance")
    def test_so_does_the_upgrade_of_one_instance(self):
        (self.app / "src" / "index.ts").write_text("edited")
        done = self.run_script("upgrade_windows.py", "--port", 1, "--to", self.app, "--published", self.temp / "release")
        self.assertEqual(done.returncode, 1)
        self.assertIn("Nothing was changed: 1 of 3 files", done.stderr)
        done = self.run_script("upgrade_windows.py", "--port", 1, "--to", self.app, "--allow-unverified")
        self.assertIn("No ready Waymark on port 1", done.stderr)


if __name__ == "__main__":
    unittest.main()
