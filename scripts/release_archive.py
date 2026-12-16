"""Build or check a Waymark release archive (#66).

    python scripts/release_archive.py --ref v0.10.0 --out waymark-0.10.0.zip   # git archive of the manifest paths, then checked
    python scripts/release_archive.py --check some-release.tar.gz             # check an archive built elsewhere

An archive passes when it holds every `required` file of scripts/release-paths.json and its CLI version equals
package.json's: then `pip install --no-deps <extracted>/cli` installs a `waymark` that reports the release version.
A single top-level folder (git archive --prefix, GitHub tarballs) is allowed. Exit code 1 lists what is missing.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tarfile
import zipfile
from contextlib import contextmanager
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = Path(__file__).with_name("release-paths.json")
CLI_INIT = "cli/src/waymark_browser/__init__.py"
VERSION = re.compile(r"^__version__\s*=\s*[\"']([^\"']+)[\"']", re.M)
FORMATS = {".zip": "zip", ".tgz": "tar.gz", ".gz": "tar.gz", ".tar": "tar"}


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


def build(ref: str, out: Path, manifest: dict | None = None, repo: Path = ROOT, prefix: str = "") -> Path:
    """git archive the manifest paths of REF (committed content only) into OUT."""
    manifest = manifest or load_manifest()
    command = ["git", "-C", str(repo), "archive", f"--format={archive_format(out)}", f"--output={out.resolve()}"]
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
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--ref", default="HEAD", help="commit or tag to archive (default HEAD; committed content only)")
    parser.add_argument("--out", type=Path, help="archive to write: .zip, .tar.gz, .tgz or .tar")
    parser.add_argument("--prefix", default="", help="top-level folder inside the archive, e.g. waymark-browser")
    parser.add_argument("--check", type=Path, metavar="ARCHIVE", help="only check an existing archive")
    opts = parser.parse_args(argv)
    if bool(opts.out) == bool(opts.check):
        parser.error("give --out (build and check) or --check ARCHIVE")
    target = opts.check or build(opts.ref, opts.out, prefix=opts.prefix)
    problems = check(target)
    for problem in problems:
        print(f"{target}: {problem}", file=sys.stderr)
    if not problems:
        print(f"{target}: ok (pip install <extracted>/cli installs the release CLI)")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
