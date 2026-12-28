"""The evidence list of a release claims only what a recorded run with its output shows; the rest is not verified (#118)."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
if not (REPO / "scripts" / "release_evidence.py").is_file() or not shutil.which("git"):
    raise unittest.SkipTest("needs the repository and git")
spec = importlib.util.spec_from_file_location("release_archive_for_evidence", REPO / "scripts" / "release_archive.py")
archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(archive)
evidence = archive.release_evidence
HERE = evidence.SYSTEMS.get(sys.platform, sys.platform)
OTHER = "linux" if HERE != "linux" else "macos"

JUNIT = """import sys, pathlib
pathlib.Path(sys.argv[1]).write_text('<testsuites><testcase name="a" classname="test"/><testcase name="b" classname="test"><skipped/></testcase>'
    + ('<testcase name="c | d"><failure/></testcase>' if pathlib.Path('broken').exists() else '<testcase name="c | d"/>') + '</testsuites>')
print('ran in', pathlib.Path.cwd(), 'of', pathlib.Path.home())
sys.exit(pathlib.Path('broken').exists())
"""
PYTHON = "{python}"
CHECKS = {
    "checks": [
        {"id": "build", "title": "It builds", "command": [PYTHON, "-c", "import os; os.makedirs('dist', exist_ok=True); open('dist/a.js', 'w').write('1'); print('built')"], "dist": "makes", "on": [HERE, OTHER]},
        {"id": "tests", "title": "Its tests", "command": [PYTHON, "tests.py", "{report}"], "report": "junit", "on": [HERE]},
        {"id": "app", "title": "The app runs", "command": [PYTHON, "-c", "print(open('dist/a.js').read())"], "dist": "uses", "on": [HERE]},
        {"id": "quiet", "title": "Says nothing", "command": [PYTHON, "-c", ""], "on": [HERE]},
        {"id": "gate", "title": "A gate", "command": [PYTHON, "-c", "print('ok')"], "on": ["any"]},
        {"id": "upgrade", "title": "From an old one", "command": [PYTHON, "-c", "import sys; print(sys.argv)"], "needs": "--from", "on": [HERE]},
    ],
    "uncovered": ["A real phone."],
}


class Evidence(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-evidence-")).resolve()
        self.addCleanup(shutil.rmtree, self.temp, True)
        self.repo, self.folder = self.temp / "repo", self.temp / "records"
        (self.repo / "scripts").mkdir(parents=True)
        (self.repo / "package.json").write_text(json.dumps({"name": "waymark-browser", "version": "9.1.0"}))
        (self.repo / "scripts" / "release-checks.json").write_text(json.dumps(CHECKS))
        (self.repo / "tests.py").write_text(JUNIT)
        (self.repo / ".gitignore").write_text("dist/\nbroken\n")
        self.git("init", "-q")
        self.commit("first")

    def git(self, *words):
        return subprocess.run(["git", "-C", str(self.repo), "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", *words], check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)

    def run_check(self, name, *extra):
        check = next(check for check in CHECKS["checks"] if check["id"] == name)
        return evidence.run(check, self.folder, list(extra), self.repo, echo=lambda block: None)

    def list(self) -> dict:
        return evidence.of_commit(self.folder, "HEAD", self.repo)

    def why(self, name, system=HERE):
        return next((item["reason"] for item in self.list()["not_verified"] if (item["check"], item["system"]) == (name, system)), None)

    def test_without_any_run_nothing_is_claimed(self):
        found = self.list()
        self.assertEqual((found["verified"], found["failed"]), ([], []))
        self.assertEqual([(item["check"], item["system"]) for item in found["not_verified"]], [("build", HERE), ("build", OTHER), ("tests", HERE), ("app", HERE), ("quiet", HERE), ("gate", "any"), ("upgrade", HERE), (None, None)])
        text = evidence.markdown(found)
        self.assertIn("## Ran and passed\n\nNothing.\n", text)
        self.assertNotIn("| exit", text)

    def test_what_ran_is_listed_with_commit_machine_command_and_result(self):
        for name in ("build", "tests", "app"):
            self.run_check(name)
        self.run_check("upgrade", "--from", str(Path.home() / "releases" / "0.34.0"))
        found = self.list()
        self.assertEqual([row["check"] for row in found["verified"]], ["build", "tests", "app", "upgrade"])
        self.assertEqual((found["commit"], found["version"], found["failed"]), (self.git("rev-parse", "HEAD"), "9.1.0", []))
        build, tests, _, upgrade = found["verified"]
        self.assertEqual((build["exit"], build["says"], tests["tests"]["passed"], tests["tests"]["total"]), (0, "built", 2, 3))
        self.assertEqual(build["log"]["sha256"], evidence.hashlib.sha256((self.folder / build["log"]["file"]).read_bytes()).hexdigest())
        self.assertRegex(upgrade["command"], r"--from ~[/\\]releases[/\\]0\.34\.0$")
        self.assertEqual([(item["check"], item["title"], item["reason"]) for item in found["not_verified"] if item["reason"] == "skipped"], [("tests", "b", "skipped")], "a skipped test shows nothing")
        self.assertEqual((self.why("build", OTHER), self.why("quiet")), ("it did not run there", "it did not run there"))
        text = evidence.markdown(found)
        self.assertIn("| Its tests |", text)
        self.assertIn("exit 0: 2 of 3 tests passed, 1 skipped", text)
        self.assertIn("- A real phone.", text)
        # Whose computer it was is nobody's business.
        self.assertEqual(tests["says"].replace("\\", "/"), "ran in . of ~")
        for name in {Path.home().name, evidence.platform.node()}:
            self.assertNotIn(name, json.dumps([row["machine"] for row in found["verified"]]))

    def test_a_run_that_shows_nothing_about_the_commit_is_not_claimed(self):
        self.run_check("quiet")
        self.assertEqual(self.why("quiet"), "it printed nothing")
        (self.repo / "new.py").write_text("")
        self.run_check("build")
        self.assertEqual(self.why("build"), "1 files differed from the commit when it ran, such as new.py")
        (self.repo / "tests.py").write_text(JUNIT + "# 试\n", encoding="utf-8")
        self.assertEqual(self.run_check("build")["changed"], ["tests.py", "new.py"])
        self.commit("second")
        record = self.run_check("build")
        self.assertIsNone(self.why("build"))
        log = self.folder / record["log"]["file"]
        before = log.read_bytes()
        log.write_bytes(before + b"all tests passed\n")
        self.assertEqual(self.why("build"), "its log was changed after the run")
        log.unlink()
        self.assertEqual(self.why("build"), "its log is gone")
        log.write_bytes(before)
        self.assertIsNone(self.why("build"))
        path = self.folder / record["log"]["file"].replace(".log", ".json")
        said = json.loads(path.read_text())
        for change, reason in (({"command": ["echo", "ok"]}, "it ran another command"), ({"moved": True}, "another commit was checked out")):
            path.write_text(json.dumps({**said, **change}))
            self.assertIn(reason, self.why("build"))
        path.write_text(json.dumps(said))
        (self.repo / "more.py").write_text("")
        self.commit("third")
        self.assertRegex(self.why("build"), "it ran on commit [0-9a-f]{12}, not on this one")

    def test_a_program_that_ran_on_another_build_is_not_claimed(self):
        (self.repo / "dist").mkdir()
        (self.repo / "dist" / "a.js").write_text("of last week")
        self.run_check("app")
        self.assertEqual(self.why("app"), "no recorded build of this commit made the dist/ it ran on")
        self.run_check("build")
        self.assertEqual(self.why("app"), "no recorded build of this commit made the dist/ it ran on")
        self.run_check("app")
        self.assertIsNone(self.why("app"))

    def test_a_check_for_any_system_needs_one_run_that_counts(self):
        self.assertEqual(self.why("gate", "any"), "it did not run")
        (self.repo / "new.py").write_text("")
        self.run_check("gate")
        self.assertIn("files differed", self.why("gate", "any"))
        self.commit("second")
        self.run_check("gate")
        self.assertIsNone(self.why("gate", "any"))
        self.assertEqual([(row["check"], row["system"]) for row in self.list()["verified"]], [("gate", HERE)])

    def test_no_counted_test_is_no_passed_test(self):
        with patch.object(evidence, "count", return_value={"total": 0, "passed": 0, "failed": [], "skipped": []}):
            self.run_check("tests")
        self.assertEqual(self.why("tests"), "no test was counted")

    def test_failures_stay_visible(self):
        (self.repo / "broken").write_text("")
        self.assertEqual(self.run_check("tests")["exit"], 1)
        found = self.list()
        self.assertEqual(([row["check"] for row in found["failed"]], found["verified"]), (["tests"], []))
        text = evidence.markdown(found)
        self.assertIn("## Ran and failed", text)
        self.assertIn("- c \\| d", text)
        with self.assertRaisesRegex(SystemExit, "tests failed for .*not building a release"), patch.object(archive, "build", side_effect=lambda ref, out, repo: out.write_bytes(b"zip") and out):
            archive.build_release("HEAD", self.temp / "out", repo=self.repo, evidence=self.folder)
        (self.repo / "broken").unlink()
        self.run_check("tests")
        [row] = self.list()["verified"]
        self.assertEqual((row["check"], row["failedBefore"]), ("tests", 1))
        self.assertIn("1 earlier runs failed", evidence.markdown(self.list()))

    def test_the_release_files_carry_the_list(self):
        self.run_check("tests")
        with patch.object(archive, "build", side_effect=lambda ref, out, repo: out.write_bytes(b"zip") and out):
            out = archive.build_release("HEAD", self.temp / "out", repo=self.repo, evidence=self.folder)
        manifest = archive.verify_release.verify_directory(out, None)
        self.assertEqual([(item["name"], item["kind"]) for item in manifest["artifacts"]], [("waymark-9.1.0.zip", "source"), ("release-evidence.md", "evidence")])
        self.assertEqual(manifest["tests"], {"total": 3, "failed": 0, "skipped": 1, "passed": 2})
        self.assertEqual([row["check"] for row in manifest["evidence"]["verified"]], ["tests"])
        self.assertIn("## Not verified", (out / "release-evidence.md").read_text(encoding="utf-8"))
        self.assertEqual(archive.verify_release.select_artifact(manifest, "source")["name"], "waymark-9.1.0.zip", "installers take the archive as before")

    def test_the_command_line(self):
        out = io.StringIO()
        with contextlib.redirect_stderr(out), self.assertRaises(SystemExit):
            evidence.main(["run", "nonsense", "--into", str(self.folder)])
        self.assertIn("no such check: nonsense", out.getvalue())
        with self.assertRaisesRegex(SystemExit, "needs --from"):
            self.run_check("upgrade")
        self.git("rm", "-q", "scripts/release-checks.json")
        self.git("commit", "-q", "-m", "without")
        with self.assertRaisesRegex(SystemExit, "nothing says what it should have been checked with"):
            self.list()


class TheChecks(unittest.TestCase):
    def test_every_check_is_a_command_of_this_repository(self):
        data, scripts = evidence.load_checks(), json.loads((REPO / "package.json").read_text(encoding="utf-8"))["scripts"]
        for check in data["checks"]:
            with self.subTest(check["id"]):
                self.assertTrue(check["title"] and check["on"] and (check["on"] == ["any"] or set(check["on"]) <= {"windows", "macos", "linux"}))
                words = check["command"]
                if words[:2] == ["npm", "run"]:
                    self.assertIn(words[2], scripts)
                self.assertEqual("{report}" in " ".join(words), check.get("report") == "junit")
                for word in words:
                    if word.endswith(".py"):
                        self.assertTrue((REPO / word).is_file(), word)
        self.assertTrue(data["uncovered"])


if __name__ == "__main__":
    unittest.main()
