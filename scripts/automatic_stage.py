"""Build an attested release for in-place updates, without starting or routing an instance."""
from __future__ import annotations

from pathlib import Path
import re

import rollout_windows as rollout
import signed_in_access
import staged_release


def _dependencies(app: Path, candidates: list[Path], version: str) -> Path:
    for folder in dict.fromkeys(candidates):
        if not (folder / "node_modules").is_dir():
            continue
        try:
            if not rollout.other_packages(app, folder):
                return folder
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue  # An older installation may lack a usable package lock.
    raise staged_release.Refused(f"No running release has matching dependencies for {version}; automatic updates do not install packages")


# What the desktop reads and runs when it starts a release, and the record that says it is whole.
STARTS = ("", "package.json", "dist/index.js", "dist/app/electron-main.js", "node_modules", "node_modules/electron/dist/electron.exe",
          f"{staged_release.KEPT}/{staged_release.FILES}")


def _verify(app: Path, expected: dict) -> None:
    try:
        closed = signed_in_access.unreadable(app / name for name in STARTS if not name or (app / name).exists())
    except PermissionError:
        closed = app
    if closed:
        raise staged_release.Refused(f"The signed-in account cannot read the release {app.name}, which was staged as administrator. "
                                     "Remove that folder as administrator; the next update stages it again")
    # Without the local inventory, check() would download another copy of the release.
    if app.resolve() != app or not (app / staged_release.KEPT / staged_release.FILES).is_file():
        raise staged_release.Refused(f"{app} is not a complete local stage")
    found = staged_release.check(app)
    if any(found[key] != value for key, value in expected.items()):
        raise staged_release.Refused(f"{app} is not the attested build of {expected['tag']}")
    if not (app / "dist/index.js").is_file() or not (app / "node_modules").is_dir():
        raise staged_release.Refused(f"{app} is missing built code or dependencies")


def prepare(home: Path, archive: Path, deps: list[Path]) -> Path:
    """The caller holds the deployment lock and has checked the publisher of this archive."""
    expected = staged_release.archive_identity(archive)
    version = expected["version"]
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version) or expected["tag"] != f"v{version}":
        raise staged_release.Refused("Automatic updates require a tagged stable release")
    releases = (home / "releases").resolve()
    releases.mkdir(parents=True, exist_ok=True)
    # Keep the port-specific manual rollout directory independent of this shared build.
    target = releases / f"{version}-auto-{expected['commit'][:12]}"
    if target.exists():
        _verify(target, expected)
        return target
    with rollout.new_release(target) as app:
        rollout.unpack_source(archive, app, version)
        rollout.build_stage(app, _dependencies(app, deps, version), version)
        staged_release.keep(archive, app)
        _verify(app, expected)
    return target
