"""Fail-closed installs (#115): only a release whose sums, manifest and archive agree is installed."""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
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

from waymark_browser import app, cli, verify_release
from waymark_browser.verify_release import MANIFEST_NAME, SUMS_NAME, VerificationError

try:
    from cli.tests._hermetic import use_temporary_home
except ImportError:
    from _hermetic import use_temporary_home

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "release_archive.py"
COMMIT = "c" * 40


def source_zip(version: str) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        archive.writestr("package.json", json.dumps({"name": "waymark-browser", "version": version}))
        archive.writestr("src/marker.txt", f"release {version}")
    return out.getvalue()


def artifact(name: str, data: bytes, kind="source", platform="any", arch="any", **extra) -> dict:
    return {"name": name, "kind": kind, "platform": platform, "arch": arch, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(), **extra}


def release(version: str, files: dict[str, bytes] | None = None, artifacts: list[dict] | None = None, **manifest) -> dict[str, bytes]:
    """The files of a published release, by name."""
    files = files or {f"waymark-{version}.zip": source_zip(version)}
    artifacts = artifacts if artifacts is not None else [artifact(name, data) for name, data in files.items()]
    raw = json.dumps({"schema": 1, "version": version, "tag": f"v{version}", "commit": COMMIT, "artifacts": artifacts, **manifest}).encode()
    listed = {**files, MANIFEST_NAME: raw}
    sums = "".join(f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in listed.items()).encode()
    return {**listed, SUMS_NAME: sums}


class Response(io.BytesIO):
    def __init__(self, url, data, length=None):
        super().__init__(data)
        self.url, self.headers = url, {"Content-Length": str(len(data) if length is None else length)}

    def geturl(self):
        return self.url


class GitHub:
    """Serves releases by tag and records every address asked for."""

    def __init__(self, **releases):
        self.releases, self.asked = {tag.replace("_", "."): files for tag, files in releases.items()}, []

    def __call__(self, url, timeout=None):
        self.asked.append(url)
        if "/releases/download/" in url:
            tag, name = url.split("/releases/download/")[1].split("/")
            if name in self.releases.get(tag, {}):
                return Response(url, self.releases[tag][name])
        raise urllib.error.HTTPError(url, 404, "Not Found", {}, None)


class InstallCase(unittest.TestCase):
    def setUp(self):
        self.home = use_temporary_home(self)
        self.target = self.home / "app"
        for item in (patch.object(app, "APP_ARCHIVE", self.home / "no-bundle.tar.gz"), contextlib.redirect_stdout(io.StringIO())):
            item.__enter__()
            self.addCleanup(item.__exit__, None, None, None)

    def install(self, github, ref=None, **options):
        with patch("urllib.request.urlopen", github):
            return app.setup(str(self.target), ref, skip_install=True, **options)

    def refused(self, github, pattern, ref="v9.1.0", **options):
        before = {path: path.read_bytes() for path in self.target.rglob("*") if path.is_file()} if self.target.exists() else None
        with self.assertRaisesRegex(SystemExit, pattern):
            self.install(github, ref, **options)
        after = {path: path.read_bytes() for path in self.target.rglob("*") if path.is_file()} if self.target.exists() else None
        self.assertEqual(after, before, "a refused install changes nothing")


class Setup(InstallCase):
    def test_a_verified_release_is_installed_and_recorded(self):
        self.install(GitHub(v9_1_0=release("9.1.0")), "v9.1.0")
        self.assertEqual((self.target / "src/marker.txt").read_text(), "release 9.1.0")
        marker = json.loads((self.target / app.SOURCE_MARKER).read_text())
        self.assertEqual((marker["verified"], marker["commit"], marker["ref"]), (True, COMMIT, "v9.1.0"))

    def test_a_missing_default_release_never_installs_main(self):
        github = GitHub()
        self.refused(github, "cannot be verified", ref=None)
        self.assertFalse([url for url in github.asked if "codeload" in url or "main" in url], "no other source is tried")
        self.assertFalse(self.target.exists())

    def test_missing_sums_or_manifest(self):
        for name in (SUMS_NAME, MANIFEST_NAME):
            with self.subTest(name=name):
                files = release("9.1.0")
                del files[name]
                self.refused(GitHub(v9_1_0=files), "published without checksums")

    def test_one_changed_byte_anywhere_is_refused(self):
        for name in release("9.1.0"):
            with self.subTest(name=name):
                files = release("9.1.0")
                data = bytearray(files[name])
                data[len(data) // 2] ^= 1
                files[name] = bytes(data)
                self.refused(GitHub(v9_1_0=files), "SHA256SUMS|SHA-256")

    def test_a_release_put_under_another_tag_is_refused(self):
        self.refused(GitHub(v9_1_0=release("9.0.0")), "describes v9.0.0, not v9.1.0")
        # Everything agrees except what is inside the archive.
        self.refused(GitHub(v9_1_0=release("9.1.0", {"waymark-9.1.0.zip": source_zip("9.0.0")})), "holds Waymark 9.0.0")

    def test_an_older_release_is_refused_unless_asked_for(self):
        github = GitHub(v9_1_0=release("9.1.0"), v9_0_9=release("9.0.9"))
        self.install(github, "v9.1.0")
        github.asked.clear()
        self.refused(github, "Refusing to downgrade Waymark 9.1.0 to 9.0.9", ref="v9.0.9")
        self.assertEqual(github.asked, [], "known from the tag, before any download")
        self.install(github, "v9.0.9", allow_downgrade=True)
        self.assertEqual((self.target / "src/marker.txt").read_text(), "release 9.0.9")

    def test_a_bundle_or_local_archive_older_than_the_app_is_refused(self):
        self.install(GitHub(v9_1_0=release("9.1.0")), "v9.1.0")
        old = self.home / "old.zip"
        old.write_bytes(source_zip("9.0.0"))
        self.refused(GitHub(), "downgrade", ref=None, archive_path=str(old))
        with patch.object(app, "APP_ARCHIVE", old):
            self.refused(GitHub(), "downgrade", ref=None)

    def test_only_a_release_tag_is_installed_without_allow_unverified(self):
        for ref in ("main", "0123abc", "a" * 40, "9.1.0"):
            with self.subTest(ref=ref):
                github = GitHub()
                self.refused(github, "--allow-unverified", ref=ref)
                self.assertEqual(github.asked, [])
        with patch.object(app, "download", return_value=source_zip("9.2.0")) as download:
            self.install(GitHub(), "main", allow_unverified=True)
        download.assert_called_once_with("main")
        self.assertIs(json.loads((self.target / app.SOURCE_MARKER).read_text())["verified"], False)

    def test_allow_unverified_alone_names_no_source(self):
        self.refused(GitHub(), "needs --ref", ref=None, allow_unverified=True)

    def test_sums_beside_a_local_archive_have_to_match(self):
        files = release("9.1.0")
        folder = self.home / "download"
        folder.mkdir()
        for name, data in files.items():
            (folder / name).write_bytes(data)
        archive = folder / "waymark-9.1.0.zip"
        self.install(GitHub(), archive_path=str(archive))
        self.assertTrue(json.loads((self.target / app.SOURCE_MARKER).read_text())["verified"])
        archive.write_bytes(source_zip("9.1.0") + b"x")
        self.refused(GitHub(), "does not match SHA256SUMS.txt", ref=None, archive_path=str(archive))

    def test_paths_outside_the_target_are_refused(self):
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w") as archive:
            archive.writestr("package.json", json.dumps({"name": "waymark-browser", "version": "9.1.0"}))
            archive.writestr("../escaped.txt", "x")
        self.refused(GitHub(v9_1_0=release("9.1.0", {"waymark-9.1.0.zip": out.getvalue()})), "unsafe path")

    def test_the_command_passes_both_flags(self):
        with patch.object(app, "setup") as setup:
            cli.main(["setup", "--ref", "main", "--allow-unverified", "--allow-downgrade", "--no-build"])
        setup.assert_called_once_with(None, "main", True, None, True, True, applications=None, port=None)


class Rules(unittest.TestCase):
    def test_artifacts_for_another_computer_do_not_count(self):
        arm, x64 = b"arm build", b"x64 build"
        manifest = {"tag": "v9.1.0", "artifacts": [artifact("waymark-arm64.exe", arm, "app", "windows", "arm64"), artifact("waymark-x64.exe", x64, "app", "windows", "x64"),
                                                   artifact("waymark-9.1.0.zip", b"src")]}
        self.assertEqual(verify_release.select_artifact(manifest, "app", ("windows", "x64"))["name"], "waymark-x64.exe")
        self.assertEqual(verify_release.select_artifact(manifest, "source", ("linux", "riscv64"))["name"], "waymark-9.1.0.zip")
        for host in (("linux", "x64"), ("macos", "arm64")):
            with self.assertRaisesRegex(VerificationError, "0 app artifacts"):
                verify_release.select_artifact(manifest, "app", host)

    def test_version_order(self):
        order = ["0.9.9", "0.10.0-alpha.2", "0.10.0-alpha.10", "0.10.0-beta", "0.10.0", "0.10.1", "1.0.0"]
        self.assertEqual(sorted(reversed(order), key=verify_release.version_key), order)
        verify_release.refuse_downgrade("0.10.0", "0.10.0")
        verify_release.refuse_downgrade(None, None)
        for target in ("0.9.9", "0.10.0-beta", None, "garbage"):
            with self.subTest(target=target), self.assertRaises(VerificationError):
                verify_release.refuse_downgrade("0.10.0", target)

    def test_malformed_sums(self):
        good = "a" * 64 + "  x.zip\n"
        self.assertEqual(verify_release.parse_sums(good), {"x.zip": "a" * 64})
        for text in ("", "a" * 63 + "  x.zip\n", good + good, "a" * 64 + "  ../x.zip\n", good + "\n"):
            with self.subTest(text=text), self.assertRaises(VerificationError):
                verify_release.parse_sums(text)

    def test_the_manifest_has_to_list_exactly_what_the_sums_list(self):
        files = release("9.1.0", {"a.zip": b"a", "b.zip": b"b"}, [artifact("a.zip", b"a")])
        with self.assertRaisesRegex(VerificationError, "do not list the same files"):
            verify_release.parse_manifest(files[MANIFEST_NAME], verify_release.parse_sums(files[SUMS_NAME].decode()), "v9.1.0")

    def test_failed_downloads_leave_no_part_file(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp) / "x.zip"
            url = "https://example.invalid/x.zip"
            cases = [(lambda *a, **k: Response(url, b"12345", length=9), None, "ended after 5 of 9"), (lambda *a, **k: Response(url, b"12345"), 4, "larger than"),
                     (lambda *a, **k: Response("http://plain.invalid/x.zip", b"1"), None, "without HTTPS")]
            for urlopen, limit, message in cases:
                with self.subTest(message=message), patch("urllib.request.urlopen", urlopen), self.assertRaisesRegex(SystemExit, message):
                    verify_release.fetch(url, target, "x.zip", limit)
                self.assertEqual(list(Path(temp).iterdir()), [])

    def test_a_present_authenticode_signature_has_to_be_valid(self):
        def answer(status, code=0):
            return lambda *_, **__: SimpleNamespace(stdout=status + "\n", returncode=code)
        with tempfile.TemporaryDirectory() as temp, patch.object(verify_release.sys, "platform", "win32"):
            binary = Path(temp) / "waymark.exe"
            binary.write_bytes(b"MZ")
            for status in ("Valid", "NotSigned"):
                self.assertEqual(verify_release.verify_authenticode(binary, runner=answer(status)), status)
            for status, code in (("HashMismatch", 0), ("NotTrusted", 0), ("", 1)):
                with self.subTest(status=status), self.assertRaises(VerificationError):
                    verify_release.verify_authenticode(binary, runner=answer(status, code))
            with patch.object(verify_release, "verify_authenticode", return_value="NotSigned"), self.assertRaisesRegex(VerificationError, "published signed"):
                verify_release.check_artifact(binary, artifact("waymark.exe", b"MZ", "app", "windows", "x64", signature="authenticode"))


@unittest.skipUnless(SCRIPT.is_file() and shutil.which("git"), "needs the full repository and git")
class ReleaseFolder(unittest.TestCase):
    """scripts/release_archive.py --release and --check, on a small repository of its own."""

    def setUp(self):
        spec = importlib.util.spec_from_file_location("release_archive", SCRIPT)
        self.script = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.script)
        self.temp = Path(tempfile.mkdtemp(prefix="wm-release-dir-"))
        self.addCleanup(shutil.rmtree, self.temp, True)
        self.repo, self.out = self.temp / "repo", self.temp / "out"
        for name in self.script.load_manifest()["required"]:
            (self.repo / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / name, self.repo / name)
        self.version = json.loads((self.repo / "package.json").read_text(encoding="utf-8"))["version"]
        self.tag = f"v{self.version}"
        paths = patch.object(self.script, "load_manifest", return_value={"paths": ["package.json", "package-lock.json", "cli", "skills"], "required": self.script.load_manifest()["required"]})
        paths.start()
        self.addCleanup(paths.stop)
        for args in (["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "x"], ["tag", self.tag]):
            subprocess.run(["git", "-C", str(self.repo), *args], check=True)

    def build(self, **options):
        return self.script.build_release("HEAD", self.out, self.tag, repo=self.repo, **options)

    def test_the_folder_it_writes_is_one_setup_installs(self):
        self.build()
        self.assertEqual(self.script.check_release(self.out, self.tag), [])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.script.main(["--check", str(self.out), "--tag", self.tag]), 0)
        manifest = json.loads((self.out / MANIFEST_NAME).read_text())
        self.assertEqual(manifest["commit"], self.script.git_commit("HEAD", self.repo))
        published = {path.name: path.read_bytes() for path in self.out.iterdir()}
        home = use_temporary_home(self)
        with patch("urllib.request.urlopen", GitHub(**{self.tag: published})), contextlib.redirect_stdout(io.StringIO()):
            target = app.setup(str(home / "app"), self.tag, skip_install=True)
        self.assertEqual(json.loads((target / app.SOURCE_MARKER).read_text())["commit"], manifest["commit"])

    def test_check_finds_a_changed_missing_or_unlisted_file(self):
        self.build()
        archive = self.out / f"waymark-{self.version}.zip"
        whole = archive.read_bytes()
        archive.write_bytes(whole[:-1] + bytes([whole[-1] ^ 1]))
        self.assertIn("does not match", self.script.check_release(self.out, self.tag)[0])
        archive.write_bytes(whole)
        (self.out / "extra.exe").write_bytes(b"x")
        self.assertIn("extra.exe is not listed", self.script.check_release(self.out, self.tag)[0])
        (self.out / "extra.exe").unlink()
        self.assertIn("describes", self.script.check_release(self.out, None)[0])
        (self.out / SUMS_NAME).unlink()
        self.assertIn("missing SHA256SUMS.txt", self.script.check_release(self.out, self.tag)[0])

    def test_a_wrong_tag_or_a_failing_test_stops_the_build(self):
        with self.assertRaisesRegex(SystemExit, "is not the tag"):
            self.script.build_release("HEAD", self.out, "v0.0.1", repo=self.repo)
        self.assertEqual(list(self.out.iterdir()), [])
        report = self.temp / "junit.xml"
        report.write_text('<testsuites><testcase name="a"/><testcase name="b"><skipped/></testcase></testsuites>')
        self.assertEqual(self.script.summarize_tests([report]), {"total": 2, "failed": 0, "skipped": 1, "passed": 1})
        report.write_text('<testsuites><testcase name="a"><failure/></testcase></testsuites>')
        with self.assertRaisesRegex(SystemExit, "1 failing"):
            self.script.summarize_tests([report])

    def test_platform_binaries_are_signed_before_they_are_hashed(self):
        binary, signer = self.temp / "waymark-setup.exe", self.temp / "sign.py"
        binary.write_bytes(b"MZ")
        signer.write_text("import sys; open(sys.argv[1], 'ab').write(b' signed')")
        with self.assertRaisesRegex(SystemExit, "say what it runs on"):
            self.script.parse_artifact(str(binary))
        command = " ".join(f'"{Path(item).as_posix()}"' for item in (sys.executable, signer))
        with patch.dict("os.environ", {"WAYMARK_SIGN_WINDOWS": command}):
            self.build(artifacts=[f"{binary}=windows/x64"])
        item = json.loads((self.out / MANIFEST_NAME).read_text())["artifacts"][1]
        self.assertEqual((item["signature"], item["platform"], item["arch"]), ("authenticode", "windows", "x64"))
        self.assertEqual((self.out / binary.name).read_bytes(), b"MZ signed")
        # The stand-in signer does not make a real signature: Windows checks Authenticode and must say so.
        expected = [f"The Authenticode signature of {binary.name} is not valid (UnknownError)"] if os.name == "nt" else []
        self.assertEqual(self.script.check_release(self.out, self.tag), expected)


if __name__ == "__main__":
    unittest.main()
