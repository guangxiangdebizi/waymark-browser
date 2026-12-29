"""Build or check a Waymark release archive (#66, #88).

    python scripts/release_archive.py --ref v0.40.2 --out waymark-0.40.2.zip   # deterministic zip + pure-Python .whl
    python scripts/release_archive.py --check some-release.tar.gz             # check an archive built elsewhere
    python scripts/release_archive.py --release out/ --tag v0.40.2 --artifact dist/x.whl   # everything a release publishes
    python scripts/release_archive.py --check out/ --tag v0.40.2              # check that folder as `waymark setup` will

An archive passes when it holds every `required` file of scripts/release-paths.json and its CLI version equals
package.json's: then `pip install --no-deps <extracted>/cli` (or the embedded offline wheel under `cli/dist/`) installs
a `waymark` that reports the release version. A single top-level folder is allowed. Exit code 1 lists what is missing.

--release writes waymark-<version>.zip, the given artifacts, build-manifest.json (tag, commit, hashes, test summary) and
SHA256SUMS.txt over all of them (#115). --evidence FOLDER adds what was really run for this commit and what was not, from the
records of scripts/release_evidence.py (#118), to the manifest and as release-evidence.md. WAYMARK_SIGN_WINDOWS / WAYMARK_SIGN_MACOS name a command that signs one binary;
it runs with the file as last argument before the hash is taken.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import xml.etree.ElementTree as ElementTree
import zipfile
from contextlib import contextmanager
from pathlib import Path

try:
    import tomllib
except ImportError:  # Python < 3.11
    tomllib = None

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = Path(__file__).with_name("release-paths.json")
CLI_INIT = "cli/src/waymark_browser/__init__.py"
CLI_PYPROJECT = "cli/pyproject.toml"
CLI_SRC_PREFIX = "cli/src/waymark_browser/"
VERSION = re.compile(r"^__version__\s*=\s*[\"']([^\"']+)[\"']", re.M)
FORMATS = {".zip": "zip", ".tgz": "tar.gz", ".gz": "tar.gz", ".tar": "tar"}
FIXED_ZIP_TIME = (2020, 1, 1, 0, 0, 0)
POSIX_FILE_MODE = 0o100644
POSIX_EXEC_MODE = 0o100755
SIGN_COMMANDS = {"windows": "WAYMARK_SIGN_WINDOWS", "macos": "WAYMARK_SIGN_MACOS"}


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# The installer's own verifier, so a release that passes here is one `waymark setup` accepts.
verify_release = _load("waymark_verify_release", ROOT / "cli" / "src" / "waymark_browser" / "verify_release.py")
release_evidence = _load("waymark_release_evidence", Path(__file__).with_name("release_evidence.py"))
EVIDENCE_NAME = "release-evidence.md"


def load_manifest(text: str | None = None) -> dict:
    data = json.loads(MANIFEST.read_text(encoding="utf-8") if text is None else text)
    for key in ("paths", "required"):
        if not isinstance(data.get(key), list) or not data[key] or not all(isinstance(item, str) and item for item in data[key]):
            raise ValueError(f"release manifest: {key} must be a list of paths")
    return data


def archive_format(out: Path) -> str:
    try:
        return FORMATS[out.suffix.lower()]
    except KeyError:
        raise SystemExit(f"{out}: use .zip, .tar.gz, .tgz or .tar") from None


def _git_tar_entries(repo: Path, ref: str, paths: list[str]) -> dict[str, tuple[bytes, bool]]:
    """Read committed files from `git archive --format=tar` with LF blobs for cross-OS determinism."""
    raw = subprocess.check_output(
        ["git", "-C", str(repo), "-c", "core.autocrlf=false", "-c", "core.eol=lf",
         "archive", "--format=tar", ref, "--", *paths]
    )
    entries: dict[str, tuple[bytes, bool]] = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as tar:
        for member in tar.getmembers():
            if not member.isfile():
                continue
            name = member.name.replace("\\", "/").lstrip("/")
            if name.startswith("./"):
                name = name[2:]
            stream = tar.extractfile(member)
            entries[name] = (stream.read() if stream else b"", bool(member.mode & 0o111))
    return entries


def _write_deterministic_zip(target: Path | io.BytesIO, entries: dict[str, tuple[bytes, bool]]) -> None:
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for name in sorted(entries):
            data, is_exec = entries[name]
            info = zipfile.ZipInfo(filename=name, date_time=FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = (POSIX_EXEC_MODE if is_exec else POSIX_FILE_MODE) << 16
            zf.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)


def _parse_pyproject(raw: bytes) -> dict:
    text = raw.decode("utf-8")
    if tomllib is not None:
        return tomllib.loads(text)
    name = re.search(r'^name\s*=\s*"([^"]+)"', text, re.M)
    desc = re.search(r'^description\s*=\s*"([^"]+)"', text, re.M)
    req_py = re.search(r'^requires-python\s*=\s*"([^"]+)"', text, re.M)
    return {"project": {
        "name": name.group(1) if name else "waymark-browser",
        "description": desc.group(1) if desc else "",
        "requires-python": req_py.group(1) if req_py else ">=3.9",
        "scripts": {"waymark": "waymark_browser.cli:main"},
    }}


def _record_digest(data: bytes) -> str:
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")


def build_pure_python_wheel(entries: dict[str, tuple[bytes, bool]]) -> tuple[str, bytes] | None:
    """Build a deterministic PEP 427 pure-Python wheel from archived `cli/` and `skills/` entries without app-source.tar.gz.
    What it holds is what cli/hatch_build.py puts into the wheel that pip builds; `check` compares the skills."""
    if CLI_INIT not in entries or CLI_PYPROJECT not in entries:
        return None
    found = VERSION.search(entries[CLI_INIT][0].decode("utf-8"))
    if not found:
        return None
    version = found.group(1)
    project = _parse_pyproject(entries[CLI_PYPROJECT][0]).get("project", {})
    pkg_name = str(project.get("name", "waymark-browser"))
    dist_name = re.sub(r"[-_.]+", "_", pkg_name)
    dist_info = f"{dist_name}-{version}.dist-info"
    wheel_entries: dict[str, tuple[bytes, bool]] = {}
    for name, (data, is_exec) in entries.items():
        if not name.startswith(CLI_SRC_PREFIX):
            continue
        rel = name[len("cli/src/"):]
        if rel.endswith("app-source.tar.gz") or "__pycache__" in rel.split("/") or rel.endswith(".pyc"):
            continue
        wheel_entries[rel] = (data, is_exec)
    wheel_entries.update({f"waymark_browser/{name}": item for name, item in entries.items() if name.startswith("skills/")})
    # The offline wheel replaces the CLI during a cutover. Its next tick must still work without a checkout.
    paths = json.loads(entries.get("scripts/release-paths.json", (b"{}", False))[0]).get("updateEngine")
    if paths:
        engine = io.BytesIO()
        _write_deterministic_zip(engine, {name: entries[name] for name in paths})
        wheel_entries["waymark_browser/update-engine.zip"] = (engine.getvalue(), False)
    readme = entries["cli/README.md"][0].decode("utf-8").replace("\r\n", "\n") if "cli/README.md" in entries else ""
    meta_lines = [
        "Metadata-Version: 2.1",
        f"Name: {pkg_name}",
        f"Version: {version}",
        f"Summary: {project.get('description', '')}",
        f"License: {project.get('license', 'MIT')}",
        f"Requires-Python: {project.get('requires-python', '>=3.9')}",
    ]
    for dep in project.get("dependencies", []):
        meta_lines.append(f"Requires-Dist: {dep}")
    for extra, deps in (project.get("optional-dependencies") or {}).items():
        meta_lines.append(f"Provides-Extra: {extra}")
        for dep in deps:
            meta_lines.append(f'Requires-Dist: {dep}; extra == "{extra}"')
    if readme:
        meta_lines.append("Description-Content-Type: text/markdown")
    metadata = ("\n".join(meta_lines) + "\n\n" + readme).encode("utf-8")
    wheel_meta = (
        "Wheel-Version: 1.0\n"
        "Generator: waymark-release-archive\n"
        "Root-Is-Purelib: true\n"
        "Tag: py3-none-any\n"
    ).encode("utf-8")
    scripts = project.get("scripts") or {"waymark": "waymark_browser.cli:main"}
    ep_lines = ["[console_scripts]", *(f"{k} = {v}" for k, v in sorted(scripts.items()))]
    wheel_entries[f"{dist_info}/METADATA"] = (metadata, False)
    wheel_entries[f"{dist_info}/WHEEL"] = (wheel_meta, False)
    wheel_entries[f"{dist_info}/entry_points.txt"] = (("\n".join(ep_lines) + "\n").encode("utf-8"), False)
    if "cli/LICENSE" in entries:
        wheel_entries[f"{dist_info}/licenses/LICENSE"] = (entries["cli/LICENSE"][0], False)
    record_lines = [f"{name},{_record_digest(wheel_entries[name][0])},{len(wheel_entries[name][0])}" for name in sorted(wheel_entries)]
    record_lines.append(f"{dist_info}/RECORD,,")
    wheel_entries[f"{dist_info}/RECORD"] = (("\n".join(record_lines) + "\n").encode("utf-8"), False)
    buf = io.BytesIO()
    _write_deterministic_zip(buf, wheel_entries)
    return f"cli/dist/{dist_name}-{version}-py3-none-any.whl", buf.getvalue()


def build(ref: str, out: Path, manifest: dict | None = None, repo: Path = ROOT, prefix: str = "") -> Path:
    """Archive the manifest paths of REF (committed content only) into OUT; .zip is cross-OS deterministic with embedded .whl."""
    manifest = manifest or load_manifest()
    fmt = archive_format(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if fmt == "zip":
        entries = _git_tar_entries(repo, ref, manifest["paths"])
        wheel = build_pure_python_wheel(entries)
        if wheel is not None:
            entries[wheel[0]] = (wheel[1], False)
        if prefix:
            pref = f"{prefix.rstrip('/')}/"
            entries = {pref + name: item for name, item in entries.items()}
        _write_deterministic_zip(out, entries)
        return out
    command = ["git", "-C", str(repo), "-c", "core.autocrlf=false", "-c", "core.eol=lf",
               "archive", f"--format={fmt}", f"--output={out.resolve()}"]
    if prefix:
        command.append(f"--prefix={prefix.rstrip('/')}/")
    subprocess.run([*command, ref, "--", *manifest["paths"]], check=True)
    return out


@contextmanager
def open_archive(path: Path):
    """Member file names (without a shared top-level folder) and a reader for them."""
    if zipfile.is_zipfile(path):
        handle = zipfile.ZipFile(path)
    else:
        handle = tarfile.open(path)
    with handle:
        if isinstance(handle, zipfile.ZipFile):
            raw = [info.filename for info in handle.infolist() if not info.is_dir()]
            read_raw = handle.read
        else:
            raw = [member.name for member in handle.getmembers() if member.isfile()]
            def read_raw(name: str) -> bytes:
                with handle.extractfile(name) as stream:
                    return stream.read()
        top = {name.split("/", 1)[0] for name in raw}
        prefix = f"{top.pop()}/" if len(top) == 1 and all("/" in name for name in raw) else ""
        yield {name[len(prefix):] for name in raw}, lambda name: read_raw(prefix + name)


def check(path: Path, manifest: dict | None = None) -> list[str]:
    """Problems that keep `pip install <archive>/cli` from installing this release's CLI; empty when it is fine."""
    manifest = manifest or load_manifest()
    with open_archive(path) as (names, read):
        problems = [f"missing {name}" for name in manifest["required"] if name not in names]
        if problems:
            return problems
        app = json.loads(read("package.json")).get("version")
        found = VERSION.search(read(CLI_INIT).decode("utf-8"))
        cli = found.group(1) if found else None
        if not app or app != cli:
            problems.append(f"CLI version {cli} does not match package.json version {app}")
        for wheel in sorted(name for name in names if name.startswith("cli/dist/") and name.endswith(".whl")):
            with zipfile.ZipFile(io.BytesIO(read(wheel))) as offline:
                held = set(offline.namelist())
            problems += [f"{wheel} lacks {name}" for name in sorted(names) if name.startswith("skills/") and not name.endswith("/") and f"waymark_browser/{name}" not in held]
    return problems


def git_commit(ref: str, repo: Path = ROOT) -> str:
    return subprocess.check_output(["git", "-C", str(repo), "rev-parse", "--verify", f"{ref}^{{commit}}"], text=True).strip()


def summarize_tests(reports: list[Path]) -> dict:
    """Totals of JUnit XML reports. A release with a failing test is not built."""
    totals = {"total": 0, "failed": 0, "skipped": 0}
    for report in reports:
        cases = list(ElementTree.parse(report).getroot().iter("testcase"))
        if not cases:
            raise SystemExit(f"{report}: no test cases")
        totals["total"] += len(cases)
        totals["failed"] += sum(1 for case in cases if case.find("failure") is not None or case.find("error") is not None)
        totals["skipped"] += sum(1 for case in cases if case.find("skipped") is not None)
    if totals["failed"]:
        raise SystemExit(f"{totals['failed']} failing tests in the reports; not building a release")
    return {**totals, "passed": totals["total"] - totals["skipped"]}


def parse_artifact(value: str) -> tuple[Path, str, str, str]:
    """FILE or FILE=platform/arch as (path, kind, platform, arch)."""
    name, _, target = value.partition("=")
    path = Path(name)
    if not path.is_file():
        raise SystemExit(f"{name}: no such artifact")
    if not target:
        kind = "wheel" if name.endswith("-none-any.whl") else "sdist" if name.endswith(".tar.gz") else None
        if kind is None:
            raise SystemExit(f"{name}: say what it runs on, e.g. {name}=windows/x64")
        return path, kind, "any", "any"
    system, _, arch = target.partition("/")
    if system not in verify_release.PLATFORMS.values() or arch not in verify_release.ARCHITECTURES.values():
        raise SystemExit(f"{value}: platform must be windows, macos or linux and architecture x64 or arm64")
    return path, "app", system, arch


def sign(path: Path, system: str) -> str | None:
    """Run the signing command configured for this platform; None when there is none."""
    command = os.environ.get(SIGN_COMMANDS.get(system, ""), "")
    if not command:
        return None
    subprocess.run([*shlex.split(command), str(path)], check=True)
    return "authenticode" if system == "windows" else "notarized"


def build_release(ref: str, folder: Path, tag: str | None = None, artifacts: list[str] | None = None,
                  reports: list[Path] | None = None, repo: Path = ROOT, evidence: Path | None = None) -> Path:
    """Write everything a release publishes into FOLDER, which must be empty."""
    if folder.exists() and any(folder.iterdir()):
        raise SystemExit(f"{folder} is not empty")
    folder.mkdir(parents=True, exist_ok=True)
    commit = git_commit(ref, repo)
    version = json.loads(subprocess.check_output(["git", "-C", str(repo), "show", f"{commit}:package.json"]))["version"]
    if tag is not None and (tag != f"v{version}" or git_commit(f"refs/tags/{tag}", repo) != commit):
        raise SystemExit(f"{tag} is not the tag of version {version} at {commit}")
    archive = build(commit, folder / f"waymark-{version}.zip", repo=repo)
    items = [{"name": archive.name, "kind": "source", "platform": "any", "arch": "any", "signature": None}]
    for path, kind, system, arch in map(parse_artifact, artifacts or []):
        target = folder / path.name
        if target.exists() or path.name in (verify_release.SUMS_NAME, verify_release.MANIFEST_NAME, EVIDENCE_NAME):
            raise SystemExit(f"{path.name}: two artifacts have this name")
        shutil.copyfile(path, target)
        items.append({"name": path.name, "kind": kind, "platform": system, "arch": arch, "signature": sign(target, system)})
    found = release_evidence.of_commit(evidence, commit, repo) if evidence else None
    if found:
        if found["failed"]:
            raise SystemExit(f"{', '.join(item['check'] for item in found['failed'])} failed for {commit[:12]}; not building a release")
        (folder / EVIDENCE_NAME).write_bytes(release_evidence.markdown(found).encode("utf-8"))
        items.append({"name": EVIDENCE_NAME, "kind": "evidence", "platform": "any", "arch": "any", "signature": None})
    for item in items:
        item.update(size=(folder / item["name"]).stat().st_size, sha256=verify_release.sha256_file(folder / item["name"]))
    manifest = {"schema": verify_release.MANIFEST_SCHEMA, "name": "waymark-browser", "version": version, "tag": tag, "commit": commit,
                "repository": verify_release.REPO, "artifacts": items, "tests": summarize_tests(reports) if reports else release_evidence.totals(found) if found else None, **({"evidence": found} if found else {})}
    (folder / verify_release.MANIFEST_NAME).write_bytes((json.dumps(manifest, indent=2) + "\n").encode("utf-8"))
    names = sorted([*(item["name"] for item in items), verify_release.MANIFEST_NAME])
    (folder / verify_release.SUMS_NAME).write_bytes(
        "".join(f"{verify_release.sha256_file(folder / name)}  {name}\n" for name in names).encode("ascii"))
    return folder


def check_release(folder: Path, tag: str | None = None) -> list[str]:
    """Problems that keep `waymark setup` from installing the release in FOLDER; empty when it is fine."""
    try:
        manifest = verify_release.verify_directory(folder, tag)
        source = verify_release.select_artifact(manifest, "source")
    except verify_release.VerificationError as error:
        return [str(error)]
    listed = {item["name"] for item in manifest["artifacts"]} | {verify_release.MANIFEST_NAME, verify_release.SUMS_NAME}
    problems = [f"{path.name} is not listed in {verify_release.SUMS_NAME}" for path in sorted(folder.iterdir()) if path.name not in listed]
    problems += [f"{source['name']}: {problem}" for problem in check(folder / source["name"])]
    if not problems:
        with open_archive(folder / source["name"]) as (_, read):
            version = json.loads(read("package.json"))["version"]
        if version != manifest["version"]:
            problems.append(f"{source['name']} holds version {version}, the manifest says {manifest['version']}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--ref", default="HEAD", help="commit or tag to archive (default HEAD; committed content only)")
    parser.add_argument("--out", type=Path, help="archive to write: .zip, .tar.gz, .tgz or .tar")
    parser.add_argument("--prefix", default="", help="top-level folder inside the archive, e.g. waymark-browser")
    parser.add_argument("--release", type=Path, metavar="DIR", help="write the archive, build-manifest.json and SHA256SUMS.txt into this empty folder")
    parser.add_argument("--artifact", action="append", default=[], metavar="FILE[=PLATFORM/ARCH]", help="with --release: publish this file too (repeatable)")
    parser.add_argument("--test-report", action="append", default=[], type=Path, metavar="XML", help="with --release: JUnit report to summarise in the manifest (repeatable)")
    parser.add_argument("--evidence", type=Path, metavar="DIR", help="with --release: records of scripts/release_evidence.py run to list")
    parser.add_argument("--tag", help="release tag vX.Y.Z the manifest must name")
    parser.add_argument("--check", type=Path, metavar="PATH", help="only check an existing archive or release folder")
    opts = parser.parse_args(argv)
    if sum(map(bool, (opts.out, opts.check, opts.release))) != 1:
        parser.error("give --out (build and check), --release DIR (build and check) or --check PATH")
    if opts.release:
        build_release(opts.ref, opts.release, opts.tag, opts.artifact, opts.test_report, evidence=opts.evidence)
    target = opts.release or opts.check or build(opts.ref, opts.out, prefix=opts.prefix)
    problems = check_release(target, opts.tag) if target.is_dir() else check(target)
    for problem in problems:
        print(f"{target}: {problem}", file=sys.stderr)
    if not problems:
        print(f"{target}: ok ({'sums, manifest and archive agree' if target.is_dir() else 'pip install <extracted>/cli installs the release CLI'})")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
