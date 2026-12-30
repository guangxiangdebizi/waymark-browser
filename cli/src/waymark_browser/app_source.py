"""Where `waymark setup` takes the app source from: the bundled archive, a published release, a local file, or (only when
the user says so) an unverified Git ref. Everything here ends in bytes plus a record of what they are."""
from __future__ import annotations

import http.client
import io
import json
import re
import stat
import tarfile
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Iterator
from pathlib import Path, PurePosixPath

from .verify_release import (REPO, SUMS_NAME, TAG, NotPublished, Unreachable, VerificationError, certificate_hint, fetch_artifact,
                             fetch_manifest, parse_sums, select_artifact, sha256_file)

SOURCE_MARKER = ".waymark-source.json"


def download(ref: str) -> bytes:
    """The source of any Git ref as GitHub packs it. Nothing published vouches for these bytes."""
    try:
        with urllib.request.urlopen(f"https://codeload.github.com/{REPO}/tar.gz/{urllib.parse.quote(ref)}", timeout=120) as response:
            return response.read()
    except urllib.error.HTTPError as error:
        failure = NotPublished if error.code == 404 else SystemExit
        raise failure(f"Could not download {REPO}@{ref}: {error}") from error
    except urllib.error.URLError as error:
        raise Unreachable(f"Could not download {REPO}@{ref}: {error.reason}{certificate_hint(error)}") from error
    except (OSError, http.client.HTTPException) as error:  # the connection ended in the middle of the answer
        raise Unreachable(f"Could not download {REPO}@{ref}: {error or type(error).__name__}") from error


def release_source(tag: str) -> tuple[bytes, dict]:
    """The source archive of a published release, checked against its sums and manifest."""
    with tempfile.TemporaryDirectory(prefix="waymark-release-") as temp:
        manifest = fetch_manifest(tag, Path(temp))
        item = select_artifact(manifest, "source")
        archive = fetch_artifact(tag, item, Path(temp)).read_bytes()
    return archive, {"repo": REPO, "ref": tag, "version": manifest["version"], "commit": manifest["commit"],
                     "artifact": item["name"], "verified": True}


def read_archive(path: str) -> tuple[bytes, dict]:
    """A local archive. A SHA256SUMS.txt beside it that names it has to match."""
    file = Path(path).expanduser()
    source: dict = {"archive": str(file.resolve())}
    try:
        data = file.read_bytes()
        sums_file = file.with_name(SUMS_NAME)
        expected = parse_sums(sums_file.read_text(encoding="utf-8")).get(file.name) if sums_file.is_file() else None
    except (OSError, UnicodeDecodeError) as error:
        raise SystemExit(f"Cannot read source archive {path}: {getattr(error, 'strerror', None) or error}") from None
    if expected:
        if sha256_file(file) != expected:
            raise VerificationError(f"{file.name} does not match {SUMS_NAME} beside it; it was not installed")
        source["verified"] = True
    return data, source


def check_ref(ref: str | None, allow_unverified: bool) -> None:
    """Only a release tag can be verified. Any other ref needs the user's explicit word."""
    if allow_unverified and not ref:
        raise SystemExit("setup: --allow-unverified needs --ref, the source to install without verification")
    if ref and not allow_unverified and not TAG.fullmatch(ref):
        raise VerificationError(f"{ref} is not a release tag (vX.Y.Z), so nothing published can vouch for its source. "
                                f"To install it unverified, pass: --ref {ref} --allow-unverified")


def _members(archive: bytes) -> Iterator[tuple[str, bool, bytes]]:
    """(name, is directory, data) of every plain file and folder; links and devices are left out."""
    if zipfile.is_zipfile(io.BytesIO(archive)):
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            for info in bundle.infolist():
                mode = info.external_attr >> 16
                if not stat.S_IFMT(mode) or stat.S_ISREG(mode) or stat.S_ISDIR(mode):
                    yield info.filename, info.is_dir(), b"" if info.is_dir() else bundle.read(info)
        return
    try:
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as tar:
            for member in tar.getmembers():
                if member.isdir() or member.isfile():
                    source = tar.extractfile(member) if member.isfile() else None
                    yield member.name, member.isdir(), source.read() if source else b""
    except (tarfile.TarError, EOFError, OSError) as error:
        raise SystemExit(f"Cannot read the source archive: {error}") from None


def safe_extract(archive: bytes, target: Path) -> None:
    """Extract a source archive, dropping a shared top-level folder and refusing paths outside target."""
    members = list(_members(archive))
    files = [PurePosixPath(name).parts for name, is_dir, _ in members if not is_dir]
    # A release zip has the app at its root; GitHub's and `git archive --prefix` tarballs have one folder around it.
    skip = 0 if ("package.json",) in files else 1
    root = target.resolve()
    for name, is_dir, data in members:
        parts = PurePosixPath(name).parts[skip:]
        if not parts:
            continue
        destination = (root / Path(*parts)).resolve()
        if ":" in name or root not in destination.parents:
            raise SystemExit(f"Refusing to extract unsafe path: {name}")
        if is_dir:
            destination.mkdir(parents=True, exist_ok=True)
        else:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)


def app_version(directory: Path) -> str | None:
    """The version in an app folder's package.json, None when it has none."""
    try:
        value = json.loads((directory / "package.json").read_text(encoding="utf-8-sig")).get("version")
    except (OSError, ValueError, AttributeError):
        return None
    return value if isinstance(value, str) and re.match(r"\d", value) else None
