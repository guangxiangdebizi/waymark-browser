"""Release archives install the CLI with `pip install <archive>/cli` (#66)."""
from __future__ import annotations

import importlib.util
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
if not (REPO / "scripts" / "release_archive.py").is_file():
    raise unittest.SkipTest("deployment tests require the full repository, not just a Python sdist")
spec = importlib.util.spec_from_file_location("release_archive", REPO / "scripts" / "release_archive.py")
release_archive = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release_archive)

try:
    import tomllib
except ImportError:  # Python < 3.11
    tomllib = None

try:
    import hatchling  # noqa: F401
    HAVE_HATCHLING = True
except ImportError:
    HAVE_HATCHLING = False

# The path list waymark-rollout/build.py archived before #66: cli/src without the files pip needs.
PRE_66_PATHS = ["src", "config", "scripts", "package.json", "package-lock.json", "tsconfig.json", "python", "cli/src", "LICENSE"]


def git_ok() -> bool:
    return shutil.which("git") is not None and (REPO / ".git").exists()


def covered(path: str, paths: list[str]) -> bool:
    return any(path == item or path.startswith(item.rstrip("/") + "/") for item in paths)


class ManifestMatchesPyproject(unittest.TestCase):
    @unittest.skipIf(tomllib is None, "tomllib needs Python 3.11+")
    def test_every_file_the_build_backend_reads_is_required(self):
        manifest = release_archive.load_manifest()
        project = tomllib.loads((REPO / "cli" / "pyproject.toml").read_text(encoding="utf-8"))
        hatch = project["tool"]["hatch"]
        needed = {"pyproject.toml", project["project"]["readme"], *project["project"].get("license-files", []),
                  hatch["version"]["path"], hatch["build"]["hooks"]["custom"].get("path", "hatch_build.py")}
        for name in sorted(needed):
            self.assertIn(f"cli/{name}", manifest["required"], f"cli/pyproject.toml reads {name}")
        for package in hatch["build"]["targets"]["wheel"]["packages"]:
            self.assertTrue(covered(f"cli/{package}", manifest["paths"]), f"wheel package cli/{package} is not archived")
        for name in manifest["required"]:
            self.assertTrue(covered(name, manifest["paths"]), f"required {name} is outside the archived paths")
            self.assertTrue((REPO / name).is_file(), f"required {name} does not exist")


@unittest.skipUnless(git_ok(), "needs git and a checkout")
class ReleaseArchive(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="wm-release-"))
        self.addCleanup(shutil.rmtree, self.temp, True)

    def test_archive_without_pyproject_is_rejected(self):
        # Before #66 the rollout archived cli/src only; the check names every missing file.
        old = self.temp / "old.zip"
        subprocess.run(["git", "-C", str(REPO), "archive", "--format=zip", f"--output={old}", "HEAD", "--", *PRE_66_PATHS], check=True)
        problems = release_archive.check(old)
        self.assertIn("missing cli/pyproject.toml", problems)
        self.assertIn("missing cli/README.md", problems)
        self.assertEqual(release_archive.main(["--check", str(old)]), 1)

    def test_version_drift_is_rejected(self):
        bad = self.temp / "drift.zip"
        with zipfile.ZipFile(bad, "w") as archive:
            for name in release_archive.load_manifest()["required"]:
                archive.writestr(name, json.dumps({"version": "0.0.1"}) if name == "package.json" else (REPO / name).read_bytes())
        self.assertTrue(any("does not match" in problem for problem in release_archive.check(bad)))

    def test_prefixed_tarball_passes(self):
        out = release_archive.build("HEAD", self.temp / "release.tar.gz", prefix="waymark-browser")
        self.assertEqual(release_archive.check(out), [])

    def test_the_offline_wheel_that_an_update_installs_brings_the_skills(self):
        """An update installs this wheel and then renews the copies of coding agents from it (#383)."""
        out = release_archive.build("HEAD", self.temp / "release.zip")
        with zipfile.ZipFile(out) as archive:
            [wheel] = [name for name in archive.namelist() if name.endswith(".whl")]
            site = self.temp / "site"
            with zipfile.ZipFile(io.BytesIO(archive.read(wheel))) as offline:
                self.assert_engine(offline)
                offline.extractall(site)
                without = self.temp / "without.whl"
                with zipfile.ZipFile(without, "w") as lame:
                    for name in offline.namelist():
                        if "/skills/" not in name:
                            lame.writestr(name, offline.read(name))
            text = archive.read("skills/waymark-browser/SKILL.md")
            bad = self.temp / "bad.zip"
            with zipfile.ZipFile(bad, "w") as copy:
                for name in archive.namelist():
                    copy.writestr(name, without.read_bytes() if name == wheel else archive.read(name))
        home = self.temp / "home"
        (home / ".claude").mkdir(parents=True)
        # Neither this checkout nor an installed command line may help out.
        done = subprocess.run([sys.executable, "-c", f"import sys; sys.path.insert(0, {str(site)!r}); from waymark_browser.cli import main; sys.exit(main(['install-skills', '--home', {str(home)!r}]))"],
                              capture_output=True, text=True, cwd=self.temp)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual((home / ".claude/skills/waymark-browser/SKILL.md").read_bytes(), text)
        self.assertEqual(release_archive.check(out), [])
        self.assertTrue(any("lacks skills/waymark-browser/SKILL.md" in problem for problem in release_archive.check(bad)), "an archive with a wheel that lacks them is not released")

    @unittest.skipUnless(HAVE_HATCHLING, "pip builds the CLI with hatchling")
    def test_pip_builds_the_release_cli_from_the_archive(self):
        out = release_archive.build("HEAD", self.temp / "release.zip")
        self.assertEqual(release_archive.check(out), [])
        extracted = self.temp / "release"
        with zipfile.ZipFile(out) as archive:
            archive.extractall(extracted)
        self.assertFalse((extracted / ".git").exists())
        wheels = self.temp / "wheels"
        done = subprocess.run([sys.executable, "-m", "pip", "wheel", "--no-deps", "--no-build-isolation", "--no-index",
                               "--disable-pip-version-check", "-w", str(wheels), str(extracted / "cli")],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout[-2000:] + done.stderr[-2000:])
        version = json.loads((extracted / "package.json").read_text(encoding="utf-8"))["version"]
        [wheel] = wheels.glob("*.whl")
        self.assertTrue(wheel.name.startswith(f"waymark_browser-{version}-"), wheel.name)
        with zipfile.ZipFile(wheel) as built:
            self.assert_engine(built)
            names = set(built.namelist())
            entry_points = built.read(f"waymark_browser-{version}.dist-info/entry_points.txt").decode()
        self.assertIn("waymark_browser/cli.py", names)
        self.assertIn("waymark_browser/skills/waymark-browser/SKILL.md", names, "waymark install-skills works from it")
        self.assertIn("waymark = waymark_browser.cli:main", entry_points)

    def assert_engine(self, wheel):
        with zipfile.ZipFile(io.BytesIO(wheel.read("waymark_browser/update-engine.zip"))) as bundle:
            self.assertEqual(set(release_archive.load_manifest()["updateEngine"]), {n for n in bundle.namelist() if not n.endswith("/")})
        with tempfile.TemporaryDirectory() as folder:
            wheel.extractall(folder)
            code = ("import pathlib; from waymark_browser import auto_update as a\n"
                    "with a._engine(pathlib.Path.cwd()) as (fleet, backend, stage):\n"
                    "    assert backend.targets(pathlib.Path.cwd(), '1.0.0')[0]['state'] == 'blocked'\n")
            done = subprocess.run([sys.executable, "-E", "-c", code], cwd=folder, capture_output=True, text=True)
            self.assertEqual(done.returncode, 0, done.stderr)


if __name__ == "__main__":
    unittest.main()
