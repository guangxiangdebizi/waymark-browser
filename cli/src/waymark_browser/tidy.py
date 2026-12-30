"""`waymark tidy`: what old versions, the backups of updates and the history take on the disk, and removing what nobody needs (#482).

It says what would go and how much that frees; only --yes removes it. Which releases and backups something still needs is
decided in scripts/old_copies.py, by the same rules as for an update. The history belongs to the Waymark that runs, which is asked.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import os
from pathlib import Path
import time

from . import instance_files
from .cli_format import examples
from .client import Client, WaymarkError

# In the order they are named. The words after a number.
KINDS = (("releases", "old version", "old versions"), ("backups", "backup of an update", "backups of updates"), ("rollbacks", "record of an old version", "records of old versions"))
HISTORY = {"steps": "steps and page snapshots", "screenshots": "screenshots", "recordings": "recordings", "tasks": "tasks", "runs": "runs of schedules", "conversations": "conversations with the assistant"}


def add_parser(sub) -> None:
    parser = sub.add_parser("tidy", help="what old versions, backups of updates and history take on the disk; removes what nobody needs with --yes", epilog=examples(
        "waymark tidy                                   # says what would go and how much that frees; removes nothing",
        "waymark tidy --yes                             # removes it",
        "waymark tidy --keep-releases 3 --keep-backups 5",
        "waymark tidy --yes --always                    # and does the same after every update that succeeded",
        "waymark tidy --never                           # not by itself any more",
        "waymark tidy --days 90                         # also the history of the running Waymark that is older than 90 days",
        "A version that an instance, a start script, a scheduled task or a program still uses stays, and so does the one an instance can go back to. Backups that you made stay."))
    parser.add_argument("--yes", action="store_true", help="really remove")
    parser.add_argument("--keep-releases", type=int, metavar="N", help="how many of the newest versions stay beside those in use (default 2)")
    parser.add_argument("--keep-backups", type=int, metavar="N", help="how many of the newest backups of updates stay for each instance (default 3)")
    parser.add_argument("--days", type=int, metavar="N", help="also what the running Waymark keeps and is older than this: steps, screenshots, tasks, runs of schedules, conversations with the assistant")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--always", action="store_true", help="remember these numbers and do it after every update that succeeded")
    group.add_argument("--never", action="store_true", help="do nothing by itself any more")
    # For the console: what it showed before somebody pressed, and that it needs no list to turn --always on or off.
    parser.add_argument("--only", action="append", help=argparse.SUPPRESS)
    parser.add_argument("--no-list", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--home", type=Path, help=argparse.SUPPRESS)


def size(count: float) -> str:
    return f"{count / 1024 ** 3:,.1f} GB" if count >= 1024 ** 3 else f"{count / 1024 ** 2:,.0f} MB"


def taken(home: Path) -> dict:
    """{kind: {count, bytes}} of the versions and the backups of updates that are there."""
    releases = [folder for folder in (home / "releases").glob("*") if folder.is_dir() and not folder.name.startswith(".")]
    copies = [folder for folders in instance_files.update_backups(home).values() for folder in folders]
    with ThreadPoolExecutor(max_workers=8) as pool:  # each folder is read from the disk, and a slow disk answers several at a time
        return {kind: {"count": len(folders), "bytes": sum(pool.map(instance_files.folder_bytes, folders))} for kind, folders in (("releases", releases), ("backups", copies))}


def _said(counts: dict[str, int]) -> str:
    words = [f"{counts[kind]} {one if counts[kind] == 1 else many}" for kind, one, many in KINDS if counts.get(kind)]
    return " and ".join([", ".join(words[:-1]), words[-1]] if len(words) > 1 else words)


def _kind(folder: str) -> str:
    return "backups" if folder.startswith("instances/") else folder.split("/")[0]


def copies(args, home: Path) -> dict:
    """The part about this computer. {} where updates never left anything."""
    from .auto_update import _engine
    from .update_feed import UpdateError
    if not any((home / name).is_dir() for name in ("releases", "rollbacks")) and not instance_files.update_backups(home):
        return {}
    try:
        with _engine(home) as (fleet, *_):
            old = fleet.old_copies
            always = old.always(home)
            keep = {name: getattr(args, f"keep_{name}") or (always or old.PROPOSED)[name] for name in old.PROPOSED}
            if min(keep.values()) < 1:
                raise WaymarkError("At least one version and one backup stay.", code="USAGE")
            try:
                lock = fleet.lock(home) if args.yes else contextlib.nullcontext()
            except OSError:
                raise WaymarkError("An update of Waymark is under way. Try again when it has ended.", code="BUSY") from None
            with lock:
                if args.always or args.never:
                    old.set_always(home, keep if args.always else None)
                found = {} if args.no_list else old.tidy(home, keep, only=set(args.only) if args.only else None, dry_run=not args.yes)
            return {**found, "keep": keep, "always": old.always(home), "last": old.settings(home).get("last")}
    except (UpdateError, RuntimeError, OSError, ValueError) as error:
        raise WaymarkError(f"Nothing was removed: {error}", code="ERROR") from error


def report(found: dict, days: int | None) -> str:
    lines, freed = [], 0
    if copies := found.get("copies"):
        dry, freed = copies["dryRun"], copies["freedBytes"]
        lines += [f"  {'would go' if dry else 'removed'}  {item['folder']}  {size(item['bytes'])}" + (f"  (its {', '.join(item['dataKept'])} stays)" if "dataKept" in item else "") for item in copies["removed"]]
        lines += [f"  stays     {item['folder']}: {item['why']}" for item in copies["kept"]]
        lines += [f"  NOT removed  {item['folder']}: {item['why']}" for item in copies["failed"]]
        counts: dict[str, int] = {}
        for item in copies["removed"]:
            counts[_kind(item["folder"])] = counts.get(_kind(item["folder"]), 0) + 1
        lines.append(f"{_said(counts) or 'No old version and no backup'} {'would go' if dry else 'went' if counts else 'had to go'}: {size(freed)}.")
        if copies["always"]:
            keep = copies["always"]
            lines.append(f"After every update that succeeded the newest {keep['releases']} versions and {keep['backups']} backups of each instance stay, and older ones go. `waymark tidy --never` ends that.")
        elif copies.get("last") is None and dry and counts:
            lines.append("Nothing of this goes by itself. `waymark tidy --yes --always` does it now and after every update.")
    else:
        lines.append("No old versions and no backups of updates on this computer.")
    if history := found.get("history"):
        rows = [f"  {'would go' if history['dryRun'] else 'removed'}  {part['count']:,} {HISTORY.get(part['kind'], part['kind'])}  {size(part['bytes'])}" for part in history["parts"] if part["count"]]
        lines += ["", f"History of the running Waymark that is older than {days} days:", *(rows or ["  none"])]
        freed += sum(part["bytes"] for part in history["parts"])
    if (found.get("copies") or found.get("history") or {}).get("dryRun") and freed:
        lines.append(f"\nNothing was removed. The same with --yes frees {size(freed)}.")
    return "\n".join(lines)


def run(args, client: Client | None, as_json: bool, emit) -> int:
    from .app import home
    root = (args.home or home()).expanduser().resolve()
    if args.days is not None and args.days < 1:
        raise WaymarkError("--days is a number of days from 1 up.", code="USAGE")
    found = {"copies": copies(args, root) or None}
    if args.days is not None:
        found["history"] = client.api("storage/cleanup", {"olderThanDays": args.days, "dryRun": not args.yes})
        if "parts" not in found["history"]:
            found["history"] = {**found["history"], "parts": []}
    emit(found if as_json else report(found, args.days), as_json)
    return int(bool((found["copies"] or {}).get("failed")))


def doctor_row(home: Path, client: Client, running: bool) -> tuple[str, str, bool]:
    """What grows, in one line. It is no fault, so it never fails the check."""
    said = []
    with contextlib.suppress(OSError):
        there = taken(home)
        said = [f"{there[kind]['count']} {one.removeprefix('old ') if there[kind]['count'] == 1 else many.removeprefix('old ')} take {size(there[kind]['bytes'])}" for kind, one, many in KINDS if there.get(kind, {}).get("count")]
    if running:
        with contextlib.suppress(WaymarkError, ValueError, AttributeError, OSError):
            for _ in range(5):  # the first count after a start is on its way
                total = client.api("storage").get("totalBytes")
                if isinstance(total, (int, float)):
                    said.append(f"the history of the Waymark that runs takes {size(total)}")
                    break
                time.sleep(0.5)
    return "Disk space", (", ".join(said) + ". `waymark tidy` says what of it can go") if said else "nothing that updates or work left behind", True
