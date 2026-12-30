"""Build an attested release for in-place updates, without starting or routing an instance."""
from __future__ import annotations

from collections.abc import Callable
from contextlib import redirect_stdout
from pathlib import Path
import re

import rollout_windows as rollout
import signed_in_access
import staged_release


LOG = "updates/packages.log"


def _staged_before(home: Path) -> list[Path]:
    """Releases on this computer, the newest first: one that no instance runs may still have the packages."""
    folders = [folder for folder in (home / "releases").iterdir() if folder.is_dir() and not folder.name.startswith(".")]
    return sorted(folders, key=lambda folder: folder.stat().st_mtime, reverse=True)


def _dependencies(app: Path, candidates: list[Path]) -> Path | None:
    for folder in dict.fromkeys(candidates):
        if not (folder / "node_modules").is_dir():
            continue
        try:
            if not rollout.other_packages(app, folder):
                return folder
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue  # An older installation may lack a usable package lock.
    return None


def _install(home: Path, app: Path, version: str, install: Callable[[Path], object] | None) -> None:
    """The packages that the lock file of this attested release names. What npm says goes to a file: the caller answers in JSON."""
    if install is None:
        raise staged_release.Refused(f"No release on this computer has matching dependencies for {version}, and this updater cannot install packages")
    log = home / LOG
    log.parent.mkdir(parents=True, exist_ok=True)
    try:
        with log.open("w", encoding="utf-8", errors="replace") as output, redirect_stdout(output):
            try:
                install(app)
            except (OSError, SystemExit) as error:
                print(error)
                raise
    except (OSError, SystemExit):
        raise staged_release.Refused(f"{version} needs packages that no release here has, and they could not be installed; {LOG} says why. "
                                     "What runs now goes on, and the next check tries again") from None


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


def prepare(home: Path, archive: Path, deps: list[Path], install: Callable[[Path], object] | None = None) -> Path:
    """The caller holds the deployment lock and has checked the publisher of this archive. `install` puts the packages of
    a release into its folder, for one that brings packages which no release here has (#486)."""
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
        found = _dependencies(app, [*deps, *_staged_before(home)])
        if found:
            rollout.build_stage(app, found, version)
        else:
            _install(home, app, version, install)
            rollout.compile_stage(app, version)
        staged_release.keep(archive, app)
        _verify(app, expected)
    return target
