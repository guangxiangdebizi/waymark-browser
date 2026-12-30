"""What updates leave on this computer and how it goes again: old releases, rollback records, and the copy of its data that
each update makes of an instance (#482). `waymark tidy` is the way to it for a person (cli/src/waymark_browser/tidy.py).

Nothing of it goes by itself until somebody turns that on (`waymark tidy --always`); then every update that succeeded does it.
What an instance, a start script, a scheduled task or a running process still uses stays, as release_prune.py says, and so do
the release an instance can go back to and every backup that has another name than the ones that updates give.
"""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import sys
import time

import release_prune
import rollout_windows as rollout

SETTINGS = "tidy.json"
# The release that runs and the one before it; and enough copies to go back past an update that went wrong unnoticed.
PROPOSED = {"releases": 2, "backups": 3}


def settings(home: Path) -> dict:
    try:
        found = rollout.read(home / SETTINGS)
        return found if isinstance(found, dict) else {}
    except (OSError, ValueError):
        return {}


def always(home: Path) -> dict | None:
    """The numbers to keep after every update, once a person has said so."""
    keep = settings(home).get("always")
    return keep if isinstance(keep, dict) and all(type(keep.get(name)) is int and keep[name] >= 1 for name in PROPOSED) else None


def set_always(home: Path, keep: dict | None) -> None:
    rollout.write(home / SETTINGS, {**settings(home), "always": keep})


def _held(home: Path) -> int | None:
    """The instance whose last update failed and that nobody has looked at yet: the copy may be all there is of its data."""
    file = home / "updates/status.json"
    found = release_prune._load(file)
    return found.get("port") if found.get("held") else None


def _backups(home: Path, keep: int, result: dict, only: set[str] | None, dry_run: bool) -> None:
    held = _held(home)
    for port, folders in release_prune._files.update_backups(home).items():
        for place, folder in enumerate(folders):
            name = f"instances/{port}/backups/{folder.name}"
            why = f"one of the newest {keep}" if place < keep else "the last update of this instance failed; look at that first" if port == held else release_prune.not_shown(name, only)
            if why:
                result["kept"].append({"folder": name, "why": why})
                continue
            size = release_prune.size_of(folder)
            if dry_run or release_prune._attempt(result, name, lambda folder=folder: _remove(folder)):
                result["removed"].append({"folder": name, "bytes": size})
                result["freedBytes"] += size


def _remove(folder: Path) -> None:
    # Under another name first: half a copy must not pass for a whole one.
    aside = folder.with_name(release_prune.ASIDE + folder.name)
    os.replace(folder, aside)
    shutil.rmtree(release_prune.long_path(aside))


def tidy(home: Path, keep: dict, *, only: set[str] | None = None, dry_run: bool = False, **known) -> dict:
    """The caller holds the deploy lock, except for a dry run: it takes half a minute, and an update must not find the lock taken by
    somebody who only looks. `keep`: how many of the newest {releases, backups} stay. `only`: what a person was shown."""
    if any(type(keep[name]) is not int or keep[name] < 1 for name in PROPOSED):
        raise RuntimeError("At least one release and one backup stay")
    result = release_prune.prune(home, keep["releases"], only=only, builds=not dry_run, dry_run=dry_run, **{**rollout.in_use(home), **known})
    if not dry_run:
        for aside in (home / "instances").glob(f"*/backups/{release_prune.ASIDE}*"):  # what an interrupted run began
            shutil.rmtree(release_prune.long_path(aside), ignore_errors=True)
    _backups(home, keep["backups"], result, only, dry_run)
    return result


def after_update(home: Path, **known) -> dict | None:
    """What a person has turned on, once an update succeeded. The update is done, so nothing that goes wrong here undoes it: it is written down."""
    keep = always(home)
    if not keep:
        return None
    try:
        found = tidy(home, keep, **known)
        last = {"removed": len(found["removed"]), "freedBytes": found["freedBytes"], "failed": [item["folder"] for item in found["failed"]]}
    except Exception as error:  # noqa: BLE001
        last = {"removed": 0, "freedBytes": 0, "failed": [], "reason": f"{type(error).__name__}: {error}"}
    last["at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    try:
        rollout.write(home / SETTINGS, {**settings(home), "last": last})
    except OSError as error:
        print(f"Old releases and backups: {error}", file=sys.stderr)
    return last
