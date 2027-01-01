"""Build an opt-in-only Windows Chromium research artifact, never install it."""

import argparse
import base64
import json
import os
import platform
import secrets
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

if __name__ == "__main__":
    # Under python -I the release verifier must still load its own sibling.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from artifact import MANIFEST, PATCH, PIN, digest, file_hash, require, stage, verify
import source_patch

ORIGIN = "https://chromium.googlesource.com/chromium/src/+/"
DEPENDENCIES = (
    "DEPS", "buildtools/win/gn.exe", "third_party/siso/cipd/siso.exe",
    "third_party/llvm-build/Release+Asserts/bin/clang-cl.exe",
    "third_party/rust-toolchain/bin/rustc.exe",
)


def dependency_hashes(src):
    """gclient installs build tools outside the tracked files of the source repository."""
    return {name: file_hash(src / name) for name in DEPENDENCIES}


def missing_files(root, paths):
    return [name for name in paths if not (root / name).is_file() or not (root / name).stat().st_size]


def run(*argv, cwd=None, **kw):
    return subprocess.run(argv, cwd=cwd, check=True, **kw)


def output(*argv, cwd=None):
    return run(*argv, cwd=cwd, stdout=subprocess.PIPE, encoding="utf-8").stdout.strip()


def remote(path):
    with urllib.request.urlopen(ORIGIN + path, timeout=45) as response:
        return response.read()


def check_data(data):
    require(digest(data) == PIN["source_sha256"], "upstream source digest mismatch")
    patch = PATCH.read_bytes()
    require(digest(patch) == PIN["patch_sha256"], "patch digest mismatch")
    result = source_patch.patched_bytes(PIN["source"], data, patch)
    require(digest(result) == PIN["patched_sha256"], "patched source digest mismatch")
    return {"version": PIN["version"], "revision": PIN["revision"],
            "patched_sha256": PIN["patched_sha256"], "scope": "source-only", "ok": True}


def check_remote():
    tag = remote(f"refs/tags/{PIN['version']}?format=JSON")
    require(tag.startswith(b")]}'"), "bad Gitiles response")
    require(json.loads(tag[4:])["commit"] == PIN["revision"], "upstream tag moved")
    url = f"{PIN['revision']}/{PIN['source']}?format=TEXT"
    return check_data(base64.b64decode(remote(url), validate=True))


def check_checkout(src):
    require((src / ".git").exists(), "need an isolated Chromium src checkout")
    require(output("git", "rev-parse", "HEAD", cwd=src) == PIN["revision"],
            "wrong Chromium revision")
    labels = dict(row.split("=") for row in
                  (src / "chrome/VERSION").read_text(encoding="ascii").splitlines() if row)
    version = ".".join(labels[key] for key in ("MAJOR", "MINOR", "BUILD", "PATCH"))
    require(version == PIN["version"], "wrong Chromium version")
    source = src / PIN["source"]
    require(not source.is_symlink() and source.resolve().is_relative_to(src),
            "source outside checkout")
    patched = file_hash(source) == PIN["patched_sha256"]
    expected = f"M {PIN['source']}" if patched else ""
    require(output("git", "status", "--porcelain=v1", "--untracked-files=normal",
                   "--ignore-submodules=none", cwd=src) == expected,
            "unexpected edits in Chromium checkout")
    run("git", "diff", "--cached", "--exit-code", "--quiet", cwd=src)
    raw = (run("git", "show", "HEAD:" + PIN["source"], cwd=src, stdout=subprocess.PIPE).stdout
           if patched else source.read_bytes())
    return {**check_data(raw), "applied": patched}


def host_info(src):
    # The SDK folder omits the servicing revision; inspect the Windows SDK product
    # rather than inferring the installed update from its headers' folder.
    query = r"""
    $ErrorActionPreference = 'Stop'
    $selector = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    $vs = if (Test-Path $selector) {
      $instances = & $selector -latest -products '*' -version '[18.0,19.0)' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 Microsoft.VisualStudio.Component.VC.ATLMFC -format json -utf8
      if ($instances) { ($instances -join [Environment]::NewLine | ConvertFrom-Json) | Select-Object -First 1 }
    }
    $kit = (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows Kits\Installed Roots' -ErrorAction SilentlyContinue).KitsRoot10
    $debug = if ($kit) { Get-Item (Join-Path $kit 'Debuggers\x64\dbghelp.dll') -ErrorAction SilentlyContinue }
    $dbg = if ($debug) { $debug.VersionInfo.FileVersionRaw.ToString() }
    $products = Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue
    $sdk = @($products | ForEach-Object { if ($_.DisplayName -match '^Windows Software Development Kit - Windows (10\.0\.\d+\.\d+)$') { $Matches[1] } })
    [pscustomobject]@{
       vs = [string]$vs.installationVersion; vs_path = [string]$vs.installationPath
       kits = [string]$kit; sdk = $sdk; debugger = [string]$dbg
       ram = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
       filesystem = ([IO.DriveInfo]::new($env:WM_CHECK_DRIVE)).DriveFormat
    } | ConvertTo-Json -Compress
    """
    raw = run("powershell.exe", "-NoProfile", "-NonInteractive", "-Command", query,
              env={**os.environ, "WM_CHECK_DRIVE": src.anchor},
              stdout=subprocess.PIPE).stdout
    return json.loads(raw)


def preflight(src):
    issues = []
    info = {"machine": platform.machine(), "system": platform.system(),
            "tools": {key: bool(shutil.which(key)) for key in ("git", "gclient", "gn", "autoninja")}}
    if os.name != "nt" or info["machine"].lower() not in ("amd64", "x86_64"):
        issues.append("requires Windows x64")
    else:
        info.update(host_info(src))
        info["free_bytes"] = shutil.disk_usage(src.anchor).free
        if sys.getwindowsversion().major < 10 or info["ram"] < 8_000_000_000:
            issues.append("requires Windows 10+ with 8 GB RAM")
        if info["filesystem"] != "NTFS" or info["free_bytes"] < 100_000_000_000:
            issues.append("requires 100 GB free on NTFS")
        if not info["vs"]:
            issues.append("requires Visual Studio 2026 with x64 C++ and ATL/MFC")
        else:
            vc = Path(info["vs_path"]) / "VC"
            version_file = vc / "Auxiliary/Build/Microsoft.VCToolsVersion.default.txt"
            info["msvc"] = version_file.read_text(encoding="ascii").strip() if version_file.is_file() else ""
            missing = missing_files(vc / "Tools/MSVC" / info["msvc"], [
                "bin/Hostx64/x64/cl.exe", "include/vector", "atlmfc/include/afx.h",
                "atlmfc/include/atlbase.h", "lib/x64/libcmt.lib",
            ])
            if not info["msvc"] or missing:
                issues.append("incomplete default MSVC toolset: " + ", ".join(missing))
        if "10.0.28000.2270" not in info["sdk"]:
            issues.append("requires SDK 10.0.28000.2270")
        elif info["kits"]:
            missing = missing_files(Path(info["kits"]), [
                "Include/10.0.28000.0/um/Windows.h", "Include/10.0.28000.0/ucrt/stdio.h",
                "Lib/10.0.28000.0/um/x64/kernel32.lib", "Lib/10.0.28000.0/ucrt/x64/ucrt.lib",
                "bin/10.0.28000.0/x64/rc.exe", "bin/10.0.28000.0/x64/midl.exe",
            ])
            if missing:
                issues.append("incomplete SDK: " + ", ".join(missing))
        else:
            issues.append("missing Windows Kits root")
        if not info["debugger"] or tuple(map(int, info["debugger"].split("."))) < (10, 0, 26100, 3323):
            issues.append("requires Debugging Tools 10.0.26100.3323+")
    if not all(info["tools"].values()):
        issues.append("put initialized depot_tools and Git on PATH")
    if " " in str(src):
        issues.append("use a checkout path without spaces")
    if not (src.parent / ".gclient").is_file() or not (src / ".git").exists():
        issues.append("missing gclient checkout")
    missing = missing_files(src, DEPENDENCIES)
    if missing:
        issues.append("incomplete gclient DEPS: " + ", ".join(missing))
    return {"ok": not issues, "issues": issues, "host": info}


def probe_guard(executable, timeout, runner=subprocess.run):
    """Never omit --user-data-dir, not even for a negative control."""
    with tempfile.TemporaryDirectory(prefix="wm-guard-") as td:
        root = Path(td).resolve()
        env = dict(os.environ)
        for key in ("LOCALAPPDATA", "APPDATA", "USERPROFILE", "TEMP", "TMP"):
            (root / key).mkdir()
            env[key] = str(root / key)
        profile = root / "research profile"
        profile.mkdir()
        cmd = [str(executable), f"--user-data-dir={profile}", "--headless",
               "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
               "--disable-component-update", "--dump-dom"]

        def launch():
            nonce = secrets.token_hex(16)
            result = runner([*cmd, "data:text/html,%3Cp%3E" + nonce + "%3C/p%3E"],
                            cwd=root, env=env, timeout=timeout, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            return result.returncode, ("<p>" + nonce + "</p>").encode() in (result.stdout or b"")

        require(launch() == (78, False) and not any(profile.iterdir()), "unmarked profile was not refused cleanly")
        (profile / ".waymark-research-profile").touch(exist_ok=False)
        for phase in ("first launch", "restart"):
            require(launch() == (0, True) and (profile / "Local State").is_file()
                    and (profile / "Default").is_dir(), f"marked profile failed: {phase}")


def build(src, destination, jobs, timeout):
    require(not destination.exists() and not destination.is_relative_to(src),
            "output must be new and outside the checkout")
    report = preflight(src)
    require(report["ok"], "; ".join(report["issues"]))
    check = check_checkout(src)
    vs = report["host"]["vs_path"]
    env = {**os.environ, "DEPOT_TOOLS_WIN_TOOLCHAIN": "0", "DEPOT_TOOLS_UPDATE": "0",
           "GYP_MSVS_OVERRIDE_PATH": vs, "vs2026_install": vs}
    depot = Path(shutil.which("gclient")).resolve().parent
    require(all(Path(shutil.which(tool)).resolve().parent == depot
                for tool in ("gn", "autoninja")), "use one depot_tools checkout")
    toolchain = {"depot_tools": output("git", "rev-parse", "HEAD", cwd=depot),
                 "inputs": dependency_hashes(src),
                 **{key: report["host"][key] for key in ("vs", "msvc", "sdk", "debugger")}}
    if not check["applied"]:
        patch = PATCH.read_bytes()
        require(digest(patch) == PIN["patch_sha256"], "unexpected patch")
        source_patch.apply(src, patch)
    require(file_hash(src / PIN["source"]) == PIN["patched_sha256"], "unexpected patched bytes")
    # No reuse of an output tree that could contain stale DLLs or previous GN arguments.
    (src / "out").mkdir(exist_ok=True)
    built = Path(tempfile.mkdtemp(prefix="waymark-", dir=src / "out"))
    rel = str(built.relative_to(src))
    (built / "args.gn").write_bytes(("\n".join(PIN["gn_args"]) + "\n").encode("ascii"))
    run(shutil.which("gn"), "gen", rel, "--fail-on-unused-args", cwd=src, env=env)
    parallel = ["-j", str(jobs)] if jobs is not None else []
    run(shutil.which("autoninja"), "-C", rel, *parallel, "chrome", cwd=src, env=env)
    require(check_checkout(src)["applied"], "source changed during build")
    require(toolchain["inputs"] == dependency_hashes(src), "build tools changed during build")
    verified = stage(src, built, destination, toolchain, lambda exe: probe_guard(exe, timeout))
    return {"ok": True, "version": PIN["version"], "manifest": str(destination / MANIFEST),
            "manifest_sha256": verified["manifest_sha256"], "scope": "built-not-admitted"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("preflight").add_argument("--src", type=Path, required=True)
    source = commands.add_parser("check").add_mutually_exclusive_group(required=True)
    source.add_argument("--src", type=Path)
    source.add_argument("--fetch", action="store_true", help="check pinned upstream WinMain only")
    make = commands.add_parser("build")
    make.add_argument("--src", type=Path, required=True)
    make.add_argument("--out", type=Path, required=True)
    make.add_argument("--jobs", type=int)
    make.add_argument("--smoke-timeout", type=int, default=120, help="seconds per startup")
    inspect = commands.add_parser("verify")
    inspect.add_argument("--manifest", type=Path, required=True)
    inspect.add_argument("--sha256", required=True, help="trusted build receipt, not downloaded metadata")
    args = parser.parse_args()
    try:
        if args.action == "check":
            result = check_remote() if args.fetch else check_checkout(args.src.resolve())
        elif args.action == "preflight":
            result = preflight(args.src.resolve())
        elif args.action == "build":
            require(args.jobs is None or args.jobs > 0, "--jobs must be positive")
            require(args.smoke_timeout > 0, "--smoke-timeout must be positive")
            result = build(args.src.resolve(), args.out.resolve(), args.jobs, args.smoke_timeout)
        else:
            result = verify(args.manifest, args.sha256)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        result = {"ok": False, "error": str(exc)}
    print(json.dumps(result, sort_keys=True))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
