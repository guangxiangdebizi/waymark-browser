"""Remove old side-by-side releases and rollback records of a managed Windows installation (#89).

`python scripts/rollout_windows.py prune --keep 2 [--dry-run]`. The caller holds the deploy lock, so nothing is being
staged. A folder that something still needs is never touched, and a release that ran keeps its data: only the program
goes, as sign-ins and evidence live in the release folder unless the instance was moved out of it.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shutil
from typing import Iterable

from release_archive import _load as _module

# What a release folder gets from the person or by running. Everything else in it came with the release.
OWN = ("data", "rollout.json", "startup.log", *(f"startup-{n}.log" for n in range(2, 7)))
OWN_CONFIG = "config/local.json"
ASIDE = ".pruning-"
# The names that updates give. A folder with another one is somebody's own.
GIVEN = {"releases": re.compile(r"\d+\.\d+\.\d+(?:-.+)?"), "rollbacks": re.compile(r"[0-9a-f]{12}-\d+")}
# A build that has not got its name yet (`new_release` in rollout_windows.py). Only the holder of the deploy lock makes one, so any other is what an interrupted one left.
STAGING = ".stage-"

_files = _module("waymark_instance_files", Path(__file__).resolve().parents[1] / "cli/src/waymark_browser/instance_files.py")
long_path, remove_tree, size_of = _files.extended, _files.remove_tree, _files.folder_bytes
SCRIPTS = (".cmd", ".bat", ".ps1", ".vbs")
_NAMED = re.compile(r'"([^"]+\.(?:cmd|bat|ps1|vbs))"|((?:[a-z]:|\\)[^\s"]+\.(?:cmd|bat|ps1|vbs))', re.IGNORECASE)
# A start script is some hundred lines at most; what is larger is another file with such a name.
SCRIPT_BYTES = 256 * 1024


def _load(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as error:
        raise RuntimeError(f"Cannot read {path}, which says what is in use; nothing was removed: {error}") from error
    return value if isinstance(value, dict) else {}


def _flat(text) -> str:
    """For comparing paths inside other text: one separator, one case, JSON's doubled backslashes undone."""
    return str(text or "").replace("\\\\", "\\").replace("\\", "/").casefold()


def _names(folder: Path, text: str) -> bool:
    """Whether a text names this folder or something in it. `0.31.0-abc` is not named by `0.31.0-abcd`."""
    return any(re.search(re.escape(_flat(path)) + r"(?![\w.+-])", text) for path in {folder, folder.resolve()})


def references(home: Path, pointers: Iterable[Path | None] = ()) -> dict[str, str]:
    """{why: text that names what is needed}. The text is searched, so a path counts wherever a file has it."""
    install = _load(home / "install.json")
    found = {"it is the installed release": install.get("app_dir", "")}
    if install.get("app_dir"):
        # Only the installed release can be rolled back, and only to the one its record names. Each older record names
        # the release before it, so counting them all would keep every release for ever.
        found["the installed release can be rolled back to it"] = (_load(Path(install["app_dir"]) / "deployment.json").get("old") or {}).get("app_dir", "")
    found["`waymark start` started it"] = _load(home / "app.json").get("app_dir", "")
    found["the installed command line is in it"] = "\n".join(
        f"{pointer}\n{pointer.read_text(encoding='utf-8', errors='replace')[:4096]}" for pointer in pointers if pointer and pointer.is_file())
    for file in sorted((home / "instances").glob("*/*")):
        # Beside its launch.cmd an instance may have a start script that somebody wrote.
        if file.name == "config.json" or file.suffix.lower() in SCRIPTS and file.stat().st_size <= SCRIPT_BYTES:
            found[f"instance {file.parent.name} starts from it"] = found.get(f"instance {file.parent.name} starts from it", "") + "\n" + file.read_text(encoding="utf-8", errors="replace")
    for name in ("service.json", "os-schedules.json"):
        found[f"{name} starts it after a sign-in or at its time"] = json.dumps(_load(home / name))
    for port, copies in _files.update_backups(home).items():
        before = _files.UPDATE_BACKUP.fullmatch(copies[0].name)[1]
        found[f"instance {port} ran it before its last update and can go back to it"] = "\n".join(
            str(folder) for folder in (home / "releases").glob(f"{before}*") if folder.name == before or folder.name.startswith(before + "-"))
    return {why: _flat(text) for why, text in found.items() if text}


def started_elsewhere(texts: Iterable[str]) -> str:
    """What scheduled tasks and shortcuts name, together with the scripts that they run."""
    texts = list(texts)
    for first, second in {match for text in texts for match in _NAMED.findall(text)}:
        try:
            script = Path(os.path.expandvars(first or second))
            if script.is_file() and script.stat().st_size <= SCRIPT_BYTES:
                texts.append(script.read_text(encoding="utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
    return _flat("\n".join(texts))


def known_ports(home: Path, releases: list[Path], routed) -> set[int]:
    """Every port a Waymark of this home was ever given: each is asked who answers there."""
    ports = {int(port) for port in routed}
    ports |= {int(folder.name) for folder in (home / "instances").glob("*") if folder.name.isdigit()}
    for release in releases:
        record = _load(release / "deployment.json")
        ports |= {side["port"] for side in (record.get("new"), record.get("old")) if isinstance(side, dict) and isinstance(side.get("port"), int)}
    installed = _load(home / "install.json").get("port")
    return ports | ({installed} if isinstance(installed, int) else set())


def _folders(parent: Path) -> list[Path]:
    """The folders directly inside, newest first. A link is not one of ours to follow or delete."""
    if not parent.is_dir():
        return []
    real = parent.resolve()
    found = [item for item in parent.iterdir() if item.is_dir() and not item.is_symlink() and item.resolve() == real / item.name and not item.name.startswith((ASIDE, STAGING))]

    def age(item: Path) -> float:
        record = item / "deployment.json"
        return (record if record.is_file() else item).stat().st_mtime
    return sorted(found, key=age, reverse=True)


def interrupted(releases: Path) -> list[Path]:
    """Builds that never became a release. The caller holds the deploy lock."""
    return [item for item in sorted(releases.glob(STAGING + "*")) if item.is_dir() and not item.is_symlink()]


def _own(folder: Path) -> list[str]:
    """What stays of a release: its data when there is any, and what says how it was set up."""
    data = folder / "data"
    config = [OWN_CONFIG] if (folder / OWN_CONFIG).is_file() else []
    return [name for name in OWN if (folder / name).exists()] + config if data.is_dir() and any(data.iterdir()) else config


def _finish(aside: Path, target: Path) -> None:
    """Bring back what stays, then delete the rest. Safe to run again after an interruption at any point."""
    for name in _own(aside):
        (target / name).parent.mkdir(parents=True, exist_ok=True)
        if (target / name).exists():
            raise RuntimeError(f"{target / name} and {aside / name} both exist; move one away by hand")
        os.replace(aside / name, target / name)
    shutil.rmtree(long_path(aside))


def prune(home: Path, keep: int, *, processes, answering, starters=tuple, pointers: Iterable[Path | None] = (), routed=(), only: set[str] | None = None, builds: bool = True, dry_run: bool = False) -> dict:
    """Keep the newest `keep` releases and rollback records and every one in use; remove the others.

    processes: [{pid, image, command}] of everything that runs; it raises when that is not known, and nothing is removed.
    starters: what scheduled tasks and shortcuts run, as text; it raises likewise.
    answering: port -> the folder the Waymark on it runs from, or None.
    only: the folders that a person was shown and agreed to; what turned up since waits for the next time.
    builds: also those that never became a release. Without the deploy lock one may be at work.
    """
    if keep < 1:
        raise RuntimeError("--keep must be at least 1")
    releases, rollbacks = _folders(home / "releases"), _folders(home / "rollbacks")
    needed = references(home, pointers)
    ports = sorted(known_ports(home, releases, routed))
    # At the same time: Windows takes two seconds to say that nobody is at a port, and up to twenty for the others.
    with ThreadPoolExecutor(max_workers=32) as pool:
        listed, named = pool.submit(processes), pool.submit(starters)
        for port, folder in zip(ports, pool.map(answering, ports)):
            if folder:
                needed[f"the Waymark on port {port} runs from it"] = _flat(Path(folder).resolve())
        live = listed.result()
        needed["a scheduled task, a shortcut or a script that one of them runs names it"] = started_elsewhere(named.result())
    result = {"dryRun": dry_run, "removed": [], "kept": [], "failed": [], "freedBytes": 0}
    for part in interrupted(home / "releases") if builds and only is None else []:
        size = size_of(part)
        if dry_run or _attempt(result, f"releases/{part.name}", lambda part=part: shutil.rmtree(long_path(part))):
            result["removed"].append({"folder": f"releases/{part.name}", "bytes": size})
            result["freedBytes"] += size
    if not dry_run:
        for aside in sorted((home / "releases").glob(ASIDE + "*")) if (home / "releases").is_dir() else []:
            _attempt(result, aside.name, lambda aside=aside: _finish(aside, aside.with_name(aside.name[len(ASIDE):])))
    installed = _load(home / "install.json").get("commit", "")[:12]
    programs = [item for item in releases if any(child.name not in (*OWN, "config") for child in item.iterdir())]
    for kind, folders in (("releases", programs), ("rollbacks", rollbacks)):
        for place, folder in enumerate(sorted(folders, key=lambda folder: not GIVEN[kind].fullmatch(folder.name))):
            why = None if GIVEN[kind].fullmatch(folder.name) else "no update gave it this name"
            why = why or next((reason for reason, text in needed.items() if _names(folder, text)), None)
            if not why and kind == "rollbacks" and installed and folder.name.startswith(installed + "-"):
                why = "it belongs to the installed release"
            if not why:
                user = next((item for item in live if any(_names(folder, _flat(item.get(key))) for key in ("image", "command"))), None)
                why = user and f"process {user.get('pid')} uses it"
            if not why and place < keep:
                why = f"one of the newest {keep}"
            name = f"{kind}/{folder.name}"
            why = why or not_shown(name, only)
            if why:
                result["kept"].append({"folder": name, "why": why})
                continue
            stays = _own(folder)
            size = size_of(folder) - sum(size_of(folder / part) if (folder / part).is_dir() else (folder / part).stat().st_size for part in stays)
            entry = {"folder": name, "bytes": size, **({"dataKept": stays} if stays else {})}
            if dry_run or _attempt(result, name, lambda folder=folder: _remove(folder)):
                result["removed"].append(entry)
                result["freedBytes"] += size
    return result


def not_shown(name: str, only: set[str] | None) -> str | None:
    return "it was not in the list that was agreed to" if only is not None and name not in only else None


def _attempt(result: dict, name: str, work) -> bool:
    try:
        work()
        return True
    except (OSError, RuntimeError) as error:
        result["failed"].append({"folder": name, "why": str(error)})
        return False


def _remove(folder: Path) -> None:
    aside = folder.with_name(ASIDE + folder.name)
    # Windows refuses this while any process has a file or its current folder in here, also one that hides its command line.
    os.replace(folder, aside)
    _finish(aside, folder)


def report(result: dict) -> str:
    mb = lambda size: f"{size / 1024 ** 2:,.0f} MB"  # noqa: E731
    verb = "would remove" if result["dryRun"] else "removed"
    lines = [f"{verb} {item['folder']} ({mb(item['bytes'])})" + (f"; stays: {', '.join(item['dataKept'])}" if "dataKept" in item else "") for item in result["removed"]]
    lines += [f"kept {item['folder']}: {item['why']}" for item in result["kept"]]
    lines += [f"NOT removed {item['folder']}: {item['why']}" for item in result["failed"]]
    return "\n".join([*lines, f"{'Would free' if result['dryRun'] else 'Freed'} {mb(result['freedBytes'])}."])
