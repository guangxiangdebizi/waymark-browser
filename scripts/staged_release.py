"""Whether a release folder on this machine is what the release published (#49).

A release publishes its archive, build-manifest.json and SHA256SUMS.txt (docs/release-verification.md). `rollout_windows.py
stage` takes version, commit and checksum from these, never from the command line alone, and keeps the two small files in the
staged folder under published/, with the hash of every file of the archive and of every file it built. The updaters compare
the folder with that before anything stops. A folder without them is compared with the release itself, downloaded for it.
A missing or wrong sum is a refusal.

The sums find damaged, partial, edited and mixed-up files. They do not hold off somebody who can write to the folder.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import zipfile

from release_archive import verify_release

KEPT, FILES = "published", "files.json"
SUMS, MANIFEST = verify_release.SUMS_NAME, verify_release.MANIFEST_NAME
UNVERIFIED = "To use it all the same, pass --allow-unverified."


class Refused(RuntimeError):
    """Nothing published vouches for these files."""


def _read(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        raise Refused(f"{path} cannot be read ({error})") from None
    if not isinstance(data, dict):
        raise Refused(f"{path} is not an object")
    return data


def identity(folder: Path) -> dict:
    """{version, commit, tag, archive, sha256} that the sums and the manifest in this folder agree on."""
    missing = [name for name in (SUMS, MANIFEST) if not (folder / name).is_file()]
    if missing:
        raise Refused(f"{folder} has no {' and no '.join(missing)}, so nothing published vouches for the release")
    try:
        manifest = verify_release.parse_manifest((folder / MANIFEST).read_bytes(), verify_release.parse_sums((folder / SUMS).read_text(encoding="utf-8")),
                                                 _read(folder / MANIFEST).get("tag"))
        item = verify_release.select_artifact(manifest, "source")
    except (verify_release.VerificationError, UnicodeDecodeError) as error:
        raise Refused(f"{folder}: {error}") from None
    return {"version": manifest["version"], "commit": manifest["commit"], "tag": manifest["tag"], "archive": item["name"], "sha256": item["sha256"]}


def archive_identity(archive: Path) -> dict:
    """The same for an archive, which has to be the one they name."""
    found = identity(archive.parent)
    if not archive.is_file():
        raise Refused(f"{archive} does not exist")
    if archive.name != found["archive"] or verify_release.sha256_file(archive) != found["sha256"]:
        raise Refused(f"{archive} is not the {found['archive']} that {SUMS} lists")
    return found


def download(tag: str, folder: Path) -> Path:
    """The archive of a published release, checked, with its sums and manifest beside it."""
    try:
        item = verify_release.select_artifact(verify_release.fetch_manifest(tag, folder), "source")
        return verify_release.fetch_artifact(tag, item, folder)
    except SystemExit as error:  # not published, not reachable, or not what was published
        raise Refused(f"{str(error).splitlines()[0].rstrip('.')}. For a release that is not public, or without a way to GitHub, name the folder with its {SUMS}, {MANIFEST} and archive") from None


def _archive_files(archive: Path) -> dict[str, str]:
    with zipfile.ZipFile(archive) as bundle:
        return {info.filename: hashlib.sha256(bundle.read(info)).hexdigest() for info in bundle.infolist() if not info.is_dir()}


def keep(archive: Path, app: Path) -> None:
    """After staging: what `check` compares with later. `archive` is one that `archive_identity` accepted."""
    folder = app / KEPT
    folder.mkdir(exist_ok=True)
    for name in (SUMS, MANIFEST):
        shutil.copyfile(archive.parent / name, folder / name)
    built = {path.relative_to(app).as_posix(): verify_release.sha256_file(path) for path in sorted((app / "dist").rglob("*")) if path.is_file()}
    (folder / FILES).write_text(json.dumps({"sha256": archive_identity(archive)["sha256"], "archive": _archive_files(archive), "built": built}, indent=1) + "\n", encoding="utf-8")


def _differences(app: Path, files: dict) -> list[str]:
    return [name for name, digest in sorted(files.items()) if not (app / name).is_file() or verify_release.sha256_file(app / name) != digest]


def check(app: Path, published: Path | None = None, *, fetch=download) -> dict:
    """The identity of a release folder whose files are the published ones; raises Refused with the reason otherwise.

    `published`: a folder with the sums, the manifest and the archive, for a computer that cannot download them."""
    version = str(_read(app / "package.json").get("version"))
    with tempfile.TemporaryDirectory(prefix="waymark-published-") as temp:
        if not published and (app / KEPT / FILES).is_file():
            found, kept = identity(app / KEPT), _read(app / KEPT / FILES)
            if kept.get("sha256") != found["sha256"] or not kept.get("archive"):
                raise Refused(f"{app / KEPT / FILES} belongs to another archive")
            files = {**kept["archive"], **kept.get("built", {})}
        else:
            archive = published / identity(published)["archive"] if published else fetch(f"v{version}", Path(temp))
            found, files = archive_identity(archive), _archive_files(archive)
    if found["version"] != version:
        raise Refused(f"{app} holds {version}, the published files describe {found['version']}")
    record = app / "deployment.json"
    staged = _read(record).get("new", {}) if record.is_file() else {}
    if staged and (staged.get("release"), staged.get("commit")) != (found["sha256"], found["commit"]):
        raise Refused(f"{app} was staged from another build than the published {found['tag'] or version}")
    wrong = _differences(app, files)
    if wrong:
        raise Refused(f"{len(wrong)} of {len(files)} files in {app} are not as published, the first: {wrong[0]}")
    return {**found, "files": len(files)}


def add_options(parser) -> None:
    parser.add_argument("--published", type=Path, metavar="DIR", help=f"compare with the {SUMS}, {MANIFEST} and archive in this folder instead of downloading them")
    parser.add_argument("--allow-unverified", action="store_true", help="use a release folder that nothing published vouches for, such as a build of your own")


def require(app: Path, opts) -> dict | None:
    """What an updater calls before anything else. None: the person said that it need not be verified."""
    if opts.allow_unverified:
        return None
    try:
        return check(app, opts.published)
    except Refused as error:
        asked = opts.published or (app / KEPT / FILES).is_file()
        raise SystemExit("\n".join([f"Nothing was changed: {error}", *([] if asked else ["That folder is --published DIR."]), UNVERIFIED])) from None
