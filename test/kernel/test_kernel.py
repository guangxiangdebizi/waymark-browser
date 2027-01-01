"""Offline negative controls; no browser download, account or installed profile."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import unquote

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "kernel"))
import artifact
import build


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory()
        self.addCleanup(td.cleanup)
        root = Path(td.name)
        self.dest = root / "stage"
        self.manifest = self.dest / artifact.MANIFEST
        self.src = root / "src"
        self.out = self.src / "out/test"
        plan = self.src / "infra/archive_config/win-archive-rel.json"
        plan.parent.mkdir(parents=True)
        files = artifact.REQUIRED | {"setup.exe"}
        plan.write_text(json.dumps({"archive_datas": [{
            "files": sorted(files - {"locales/en-US.pak"}),
            "file_globs": ["locales\\*.pak"],
            "gcs_path": "Win_x64/{%position%}/chrome-win.zip",
        }]}), encoding="utf-8")
        for name in files:
            file = self.out / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(("fixture only: " + name).encode())

    def stage(self, probe=lambda _exe: None):
        return artifact.stage(self.src, self.out, self.dest, {"fixture": True}, probe)["manifest_sha256"]

    def test_verifier_contract(self):
        pin = self.stage()
        self.assertFalse((self.dest / "setup.exe").exists())
        p = subprocess.run([sys.executable, "-I", "-B", build.__file__, "verify", "--manifest",
                            str(self.manifest), "--sha256", pin], capture_output=True, check=True)
        report = json.loads(p.stdout)
        self.assertTrue(report["ok"])
        self.assertEqual(report["version"], artifact.PIN["version"])
        self.assertEqual(report["files"]["chrome.exe"], artifact.file_hash(self.dest / "chrome.exe"))

    def test_missing_runtime(self):
        (self.out / "chrome_elf.dll").rename(self.out / "other.dll")
        with self.assertRaisesRegex(ValueError, "missing runtime"):
            self.stage()
        self.assertFalse(self.manifest.exists())

    def test_file_mutation(self):
        pin = self.stage()
        (self.dest / "chrome.dll").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "content changed"):
            artifact.verify(self.manifest, pin)

    def test_new_dll(self):
        pin = self.stage()
        (self.dest / "extra.dll").write_bytes(b"not part of build")
        with self.assertRaisesRegex(ValueError, "file set"):
            artifact.verify(self.manifest, pin)

    def test_tampered_receipt_and_wrong_version(self):
        pin = self.stage()
        modified = json.loads(self.manifest.read_bytes())
        modified["version"] = "1.2.3.4"
        self.manifest.write_text(json.dumps(modified), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "manifest digest"):
            artifact.verify(self.manifest, pin)
        with self.assertRaisesRegex(ValueError, "unapproved source"):
            artifact.verify(self.manifest, artifact.file_hash(self.manifest))

    def test_hardlink(self):
        pin = self.stage()
        os.link(self.dest / "chrome.exe", self.dest.parent / "alias")
        with self.assertRaisesRegex(ValueError, "not independent"):
            artifact.verify(self.manifest, pin)

    def test_manifest_path_traversal(self):
        self.stage()
        meta = json.loads(self.manifest.read_bytes())
        meta["files"]["../unrelated"] = "0" * 64
        self.manifest.write_text(json.dumps(meta), encoding="ascii")
        with self.assertRaisesRegex(ValueError, "file set"):
            artifact.verify(self.manifest, artifact.file_hash(self.manifest))

    def test_never_overwrite_output(self):
        pin = self.stage()
        with self.assertRaises(FileExistsError):
            self.stage()
        self.assertEqual(pin, artifact.file_hash(self.manifest))

    def test_smoke_failure_never_emits_manifest(self):
        def ignored_guard(cmd, **kw):
            self.assertTrue(cmd[1].startswith("--user-data-dir="))
            self.assertEqual(Path(cmd[1].split("=", 1)[1]).parent, kw["cwd"])
            return subprocess.CompletedProcess(cmd, 0)

        with self.assertRaisesRegex(ValueError, "unmarked profile"):
            self.stage(lambda exe: build.probe_guard(exe, 1, runner=ignored_guard))
        self.assertFalse(self.manifest.exists())

    def test_smoke_must_restart_marked_profile(self):
        results = iter([78, 0, 1])

        def fail_restart(cmd, **kw):
            code = next(results)
            profile = Path(cmd[1].split("=", 1)[1])
            self.assertEqual((profile / ".waymark-research-profile").exists(), code != 78)
            if code == 0:
                (profile / "Local State").touch()
                (profile / "Default").mkdir()
            return subprocess.CompletedProcess(cmd, code, stdout=unquote(cmd[-1]).encode() if code == 0 else b"")

        with self.assertRaisesRegex(ValueError, "restart"):
            self.stage(lambda exe: build.probe_guard(exe, 1, runner=fail_restart))
        self.assertFalse(self.manifest.exists())

    def test_launcher_exit_with_previous_profile_is_not_a_restart(self):
        calls = []
        def stale(cmd, **kwargs):
            calls.append(cmd[-1])
            if len(calls) == 1:
                return subprocess.CompletedProcess(cmd, 78, stdout=b"")
            profile = Path(cmd[1].split("=", 1)[1])
            if len(calls) == 2:
                (profile / "Local State").touch()
                (profile / "Default").mkdir()
            # A launcher that exits before the second browser finished. Replay old output.
            return subprocess.CompletedProcess(cmd, 0, stdout=unquote(calls[1]).encode())
        with self.assertRaisesRegex(ValueError, "restart"):
            self.stage(lambda exe: build.probe_guard(exe, 1, runner=stale))
        self.assertFalse(self.manifest.exists())

    def test_approved_fresh_launch_and_restart_emit_different_documents(self):
        seen = set()
        def new_document(cmd, **kwargs):
            profile = Path(cmd[1].split("=", 1)[1])
            if not (profile / ".waymark-research-profile").exists():
                return subprocess.CompletedProcess(cmd, 78, stdout=b"")
            (profile / "Local State").touch()
            (profile / "Default").mkdir(exist_ok=True)
            self.assertNotIn(cmd[-1], seen)
            seen.add(cmd[-1])
            return subprocess.CompletedProcess(cmd, 0, stdout=unquote(cmd[-1]).encode())
        self.stage(lambda exe: build.probe_guard(exe, 1, runner=new_document))
        self.assertEqual(len(seen), 2)

    def test_partial_checkout_cannot_look_ready(self):
        (self.src / ".git").mkdir()
        (self.src.parent / ".gclient").touch()
        issues = build.preflight(self.src)["issues"]
        self.assertTrue(any("DEPS" in issue for issue in issues), issues)

    def test_change_of_real_compiler_invalidates_build_identity(self):
        for file in build.DEPENDENCIES:
            tool = self.src / file
            tool.parent.mkdir(parents=True, exist_ok=True)
            tool.write_bytes(b"one")
        before = build.dependency_hashes(self.src)
        (self.src / "third_party/llvm-build/Release+Asserts/bin/clang-cl.exe").write_bytes(b"two")
        self.assertNotEqual(before, build.dependency_hashes(self.src))

    def test_probe_mutation_blocks_manifest(self):
        with self.assertRaisesRegex(ValueError, "changed during"):
            self.stage(lambda exe: exe.write_bytes(b"replacement"))
        self.assertFalse(self.manifest.exists())

    def test_source_drift(self):
        with self.assertRaisesRegex(ValueError, "upstream source"):
            build.check_data(b"not the pinned source")
        self.assertEqual(artifact.file_hash(artifact.PATCH), artifact.PIN["patch_sha256"])

    def test_builder_and_scratch_have_identical_bytes_across_git_configs(self):
        change = b"--- a/demo.cc\n+++ b/demo.cc\n@@ -1 +1 @@\n-a\n+b\n"
        for mode in ("true", "input", "false"):
            with patch.dict(os.environ, {"GIT_CONFIG_COUNT": "1",
                                         "GIT_CONFIG_KEY_0": "core.autocrlf",
                                         "GIT_CONFIG_VALUE_0": mode}):
                self.assertEqual(build.source_patch.patched_bytes("demo.cc", b"a\n", change), b"b\n")


def compile_guard(tmp):
    """Test the actual added helper with a local MSVC and SDK, not a Python emulation."""
    vswhere = Path(os.environ["ProgramFiles(x86)"]) / "Microsoft Visual Studio/Installer/vswhere.exe"
    if not vswhere.is_file():
        raise unittest.SkipTest("vswhere not installed")
    root = build.output(str(vswhere), "-latest", "-products", "*", "-requires",
                        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
                        "-property", "installationPath")
    if not root:
        raise unittest.SkipTest("local MSVC unavailable")
    vc = max((Path(root) / "VC/Tools/MSVC").glob("*/bin/Hostx64/x64/cl.exe")).parents[3]
    from winreg import OpenKey, QueryValueEx, HKEY_LOCAL_MACHINE
    with OpenKey(HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots") as reg:
        kits = Path(QueryValueEx(reg, "KitsRoot10")[0])
    include = max((kits / "Include").glob("*/um/Windows.h")).parents[1]
    lib = kits / "Lib" / include.name
    patch = artifact.PATCH.read_text(encoding="ascii").splitlines()
    begin = next(i for i, line in enumerate(patch) if line.startswith("+bool IsResearchDirectory("))
    end = patch.index("+}", begin)
    (tmp / "guard.inc").write_text("\n".join(line[1:] for line in patch[begin:end + 1]), encoding="ascii")
    exe = tmp / "guard.exe"
    includes = (vc / "include", include / "um", include / "shared", include / "ucrt")
    libs = (vc / "lib/x64", lib / "um/x64", lib / "ucrt/x64")
    subprocess.run([vc / "bin/Hostx64/x64/cl.exe", "/nologo", "/std:c++20", "/EHsc",
                    "/W4", "/WX", *("/I" + str(d) for d in (*includes, tmp)), HERE / "guard.cc",
                    "/Fe:" + str(exe), "/link", *("/LIBPATH:" + str(d) for d in libs)],
                   cwd=tmp, check=True)
    return exe


@unittest.skipUnless(os.name == "nt", "Windows-only Chromium guard")
class NativeGuardTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        td = tempfile.TemporaryDirectory()
        cls.addClassCleanup(td.cleanup)
        cls.root = Path(td.name)
        cls.exe = compile_guard(cls.root)

    def check(self, profile, expected=78):
        cmd = [self.exe] + ([] if profile is None else [str(profile)])
        self.assertEqual(subprocess.run(cmd, cwd=self.root).returncode, expected, profile)

    def test_missing_relative_unc_and_overlong(self):
        for arg in (None, "", "relative", "C:relative", r"\\host\share", "C:\\" + "a" * 260):
            self.check(arg)

    def test_empty_marker_and_restart(self):
        profile = self.root / "test profile"
        profile.mkdir()
        self.check(profile)
        marker = profile / ".waymark-research-profile"
        marker.touch()
        self.check(profile, 0)
        (profile / "Local State").write_bytes(b"retained")
        self.check(profile, 0)
        self.check("test profile")
        self.check(str(profile) + "\\")
        self.check(str(profile) + "\\..\\test profile")
        self.check(str(profile) + "\\.")
        marker.write_bytes(b"wrong")
        self.check(profile)

    def test_default_directory_and_marker_directory(self):
        default = self.root / "User Data"
        default.mkdir()
        (default / ".waymark-research-profile").touch()
        self.check(default)
        profile = self.root / "dir-marker"
        (profile / ".waymark-research-profile").mkdir(parents=True)
        self.check(profile)

    def test_reparse_point_ancestor(self):
        real = self.root / "real"
        alias = self.root / "alias"
        child = real / "profile"
        child.mkdir(parents=True)
        (child / ".waymark-research-profile").touch()
        subprocess.run(["powershell.exe", "-NoProfile", "-Command",
                        "New-Item -ItemType Junction -Path alias -Target (Resolve-Path real) -ErrorAction Stop | Out-Null"],
                       cwd=self.root, check=True)
        self.check(child, 0)
        self.check(alias / "profile")


if __name__ == "__main__":
    unittest.main()
