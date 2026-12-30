"""The instance entry writer, shared by the CLI, rollout and in-place updater."""
from __future__ import annotations

import contextlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import tempfile
import time

# Profiles without a proxy of their own leave through these (src/browser/engine/ExternalEngines.ts).
PROXY_VARIABLES = ("HTTP_PROXY", "HTTPS_PROXY")
CLEAN_ENV_PREFIXES = ("WAYMARK_", "AGENT_BROWSER_", "ELECTRON_", "PYTHONPATH", "NODE_OPTIONS")


def extended(path: Path) -> str:
    """The path in the form Windows does not cut off at 260 characters: node_modules and browser caches go past that."""
    full = str(Path(path).resolve())
    return full if os.name != "nt" or full.startswith("\\\\?\\") else "\\\\?\\" + full


def remove_tree(folder: Path) -> bool:
    """False when something of it stays, such as a file that a process holds which is about to end."""
    for _ in range(10):
        shutil.rmtree(extended(folder), ignore_errors=True)
        if not folder.exists():
            return True
        time.sleep(0.5)
    return False


def folder_bytes(folder: Path) -> int:
    """How much is in a folder, links left out. A release has some 13,000 files, so the sizes come with the names of a folder and none is asked for."""
    total, folders = 0, [extended(folder)]
    while folders:
        with contextlib.suppress(OSError), os.scandir(folders.pop()) as entries:
            for entry in entries:
                with contextlib.suppress(OSError):
                    if entry.is_dir(follow_symlinks=False):
                        folders.append(entry.path)
                    else:
                        total += entry.stat(follow_symlinks=False).st_size
    return total


UPDATE_BACKUP = re.compile(r"(\d+\.\d+\.\d+)-(\d{8}-\d{6})")


def update_backups(home: Path) -> dict[int, list[Path]]:
    """The copies of its data that updates made of each instance, the newest first. One with any other name is somebody's own."""
    found: dict[int, list[Path]] = {}
    for folder in (home / "instances").glob("*/backups/*"):
        port = folder.parent.parent.name
        if port.isdecimal() and UPDATE_BACKUP.fullmatch(folder.name) and folder.is_dir() and folder.resolve() == folder.parent.parent.parent.resolve() / port / "backups" / folder.name:
            found.setdefault(int(port), []).append(folder)
    return {port: sorted(folders, key=lambda folder: folder.name.rsplit("-", 2)[1:], reverse=True) for port, folders in sorted(found.items())}


@contextlib.contextmanager
def beside(parent: Path, prefix: str):
    """An empty folder in `parent` with the permissions `parent` gives, removed at the end.

    The temporary folders of Python let only their maker in, and what is moved out of one keeps that: when the maker was an
    administrator, the account that is signed in could not read the release that was built there (#460).
    """
    parent.mkdir(parents=True, exist_ok=True)
    folder = parent / f"{prefix}{secrets.token_hex(4)}"
    folder.mkdir()
    try:
        yield folder
    finally:
        remove_tree(folder)


def write(path, data):
    if not isinstance(data, bytes):
        data = (json.dumps(data, indent=2) + "\n").encode()
    with contextlib.suppress(OSError):
        if path.read_bytes() == data:
            return  # also on a full disk, where an upgrade puts back what was there
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temporary = Path(f.name)
    try:
        with temporary.open("wb") as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


SWITCHING = "switching.lock"


@contextlib.contextmanager
def switching(root: Path):
    """While an updater has the instance of this folder closed. Whoever would start it meanwhile waits for the updater instead
    (`await_update` in instances.py): the release from before would come up in between, and the update fail at its data.

    The system lets go of the lock when the updater ends, however that comes about.
    """
    with (root / SWITCHING).open("a+b") as file:
        with contextlib.suppress(OSError):
            if os.name == "nt":
                import msvcrt
                file.seek(0)
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def _batch_escape(value: str) -> str:
    if any(char in value for char in ['"', '\r', '\n', '\x00']):
        raise ValueError("Invalid character in a launch parameter")
    return value.replace("%", "%%")


def startup_logs(log_path: Path) -> list[Path]:
    """The names a start may write its output to: startup.log, startup-2.log, …"""
    return [log_path, *(item for item in log_path.parent.glob(f"{log_path.stem}-*{log_path.suffix}")
                        if item.stem[len(log_path.stem) + 1:].isdigit())]


def write_launch_script(app: Path, exe: str | Path, entry: str | Path, env: dict[str, str], log_path: Path,
                        script: Path | None = None, args: tuple[str, ...] = ()) -> Path:
    script = script or app / "launch-detached.cmd"
    clear_keys = sorted({
        "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "PYTHONPATH",
        *(k for k in os.environ if k.upper().startswith(CLEAN_ENV_PREFIXES) and k not in env),
        # Whoever runs it later may have an exit in their shell. One that the instance does not have is not to become its own (#360).
        *(name for name in PROXY_VARIABLES if name not in {k.upper() for k in env}),
    })
    lines = ["@echo off", "setlocal DisableDelayedExpansion", "chcp 65001 >nul", f'cd /d "{_batch_escape(str(app))}"']
    for key in clear_keys:
        if key not in env:
            lines.append(f'set "{key}="')
    # Whatever of Waymark's the caller set for this instance; clean_env() keeps the caller's own variables out of `env`.
    lines += [f'set "{key}={_batch_escape(str(env[key]))}"' for key in sorted(env) if key.upper().startswith(("WAYMARK_", *PROXY_VARIABLES))]
    # A browser that outlives its Waymark inherited the handle cmd opened the log with, and cmd shares that with no other
    # writer. Writing to the same name then ends the script before Waymark starts, so it takes the first name that is free.
    # Only advance past an existing file. If a new one cannot be created the folder is not writable.
    next_log = _batch_escape(str(log_path.with_suffix(""))) + "-%INDEX%" + _batch_escape(log_path.suffix)
    lines += [f'for %%L in ("{_batch_escape(str(log_path))}") do set "LOG=%%~L"', 'set "INDEX=1"', ':trylog',
              '2>nul (>>"%LOG%" (call )) && goto logready', 'if not exist "%LOG%" goto nolog',
              'set /a INDEX+=1 >nul', f'set "LOG={next_log}"', 'goto trylog', ':nolog', 'set "LOG=NUL"', ':logready']
    words = " ".join(f'"{_batch_escape(str(word))}"' for word in (exe, *args, entry))
    lines.append(f'{words} >> "%LOG%" 2>&1 < NUL')
    write(script, ("\r\n".join(lines) + "\r\n").encode("utf-8"))
    return script
