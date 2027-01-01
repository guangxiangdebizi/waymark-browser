"""Windows research runtime packaging and verification, without launching code."""

import hashlib
import json
import re
import shutil
import stat
from pathlib import Path

HERE = Path(__file__).resolve().parent
PIN = json.loads((HERE / "pin.json").read_text(encoding="utf-8"))
PATCH = HERE / "research-profile.patch"
MANIFEST = "waymark-build.json"
REQUIRED = {
    "chrome.exe", "chrome.dll", "chrome_elf.dll", "resources.pak",
    "chrome_100_percent.pak", "chrome_200_percent.pak", "icudtl.dat",
    "v8_context_snapshot.bin", "locales/en-US.pak",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file_hash(path):
    sha = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha.update(chunk)
    return sha.hexdigest()


def ordinary(path):
    info = path.lstat()
    require(not (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            and not stat.S_ISLNK(info.st_mode), f"link or reparse point: {path.name}")
    return info


def inventory(root):
    """Walk the local files rather than treating manifest entries as trusted paths."""
    require(stat.S_ISDIR(ordinary(root).st_mode), "not a directory")
    result = {}

    def visit(folder):
        for entry in sorted(folder.iterdir()):
            kind = ordinary(entry)
            name = entry.relative_to(root).as_posix()
            if stat.S_ISDIR(kind.st_mode):
                require(any(entry.iterdir()), f"empty directory: {name}")
                visit(entry)
            else:
                require(stat.S_ISREG(kind.st_mode) and kind.st_nlink == 1,
                        f"file is not independent: {name}")
                if name != MANIFEST:
                    require(name not in REQUIRED or kind.st_size, f"empty runtime: {name}")
                    result[name] = file_hash(entry)

    visit(root)
    require(REQUIRED <= result.keys(), f"missing runtime: {sorted(REQUIRED - result.keys())}")
    return result


def verify(path, expected):
    require(re.fullmatch(r"[a-f0-9]{64}", expected), "expected a lowercase SHA-256 pin")
    require(path.name == MANIFEST, f"expected {MANIFEST}")
    for directory in reversed(path.absolute().parents):
        ordinary(directory)
    require(stat.S_ISREG(ordinary(path).st_mode), "not a regular manifest")
    raw = path.read_bytes()
    require(digest(raw) == expected, "manifest digest mismatch")
    meta = json.loads(raw)
    require(isinstance(meta, dict) and set(meta) == {*PIN, "files", "toolchain"},
            "unexpected manifest fields")
    require(all(meta[key] == value for key, value in PIN.items()), "unapproved source or build")
    require(file_hash(PATCH) == PIN["patch_sha256"], "patch digest mismatch")
    require(meta["files"] == inventory(path.parent), "runtime file set or content changed")
    return {**meta, "ok": True, "manifest_sha256": expected}


def stage(src, built, destination, toolchain, probe):
    """Follow the pinned Windows archive list, not a recursive copy of a build tree."""
    archive = src / "infra/archive_config/win-archive-rel.json"
    spec = json.loads(archive.read_text(encoding="utf-8"))["archive_datas"][0]
    require(spec["gcs_path"].endswith("/chrome-win.zip"), "unexpected archive layout")
    destination.mkdir(parents=True, exist_ok=False)
    for pattern in spec["files"] + spec["file_globs"]:
        if pattern in ("setup.exe", "interactive_ui_tests.exe"):
            continue
        for path in built.glob(pattern.replace("\\", "/")):
            name = path.relative_to(built)
            require(path.resolve().is_relative_to(built.resolve()), "input escaped the build")
            require(stat.S_ISREG(ordinary(path).st_mode), f"invalid input: {name}")
            to = destination / name
            to.parent.mkdir(parents=True, exist_ok=True)
            require(not to.exists(), f"duplicate file: {name}")
            shutil.copyfile(path, to)
    files = inventory(destination)
    probe(destination / PIN["executable"])
    require(files == inventory(destination), "runtime changed during guard smoke")
    metadata = {**PIN, "toolchain": toolchain, "files": files}
    payload = (json.dumps(metadata, sort_keys=True, indent=2) + "\n").encode("ascii")
    path = destination / MANIFEST
    with path.open("xb") as stream:
        stream.write(payload)
    return verify(path, digest(payload))
