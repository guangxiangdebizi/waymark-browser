"""The log `waymark start` keeps of the app: opened for appending, and rotated at 10 MB with three older files (#89)."""
from __future__ import annotations

import os
from pathlib import Path

MAX_BYTES = 10 * 1024 * 1024
KEEP = 3
IS_WINDOWS = os.name == "nt"


def rotate(path: Path, max_bytes: int = MAX_BYTES, keep: int = KEEP) -> bool:
    """Move a log over the limit to app.log.1, older ones on to .2 and .3. False when nothing was moved.

    Windows does not rename a file that another running instance writes to; that instance then rotates it itself.
    """
    try:
        if path.stat().st_size < max_bytes:
            return False
        older = [path.with_name(f"{path.name}.{n}") for n in range(1, keep + 1)]
        older[-1].unlink(missing_ok=True)
        for source, target in reversed(list(zip([path, *older], older))):
            if source.exists():
                os.replace(source, target)
        return True
    except OSError:
        return False


def open_log(path: Path):
    """(file, whether every write goes to its end whatever happened to it meanwhile).

    The running app empties its log once it is large (src/core/logRotation.ts). On Windows a handle opened the usual way
    would then leave a hole as long as the old log, so it is opened with the right to append and no other.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    rotate(path)
    if not IS_WINDOWS:
        return open(path, "a", encoding="utf-8"), True
    try:
        return _append_only(path), True
    except (ImportError, OSError, AttributeError, TypeError):
        return open(path, "a", encoding="utf-8"), False


def _append_only(path: Path):
    import _winapi
    import msvcrt

    append_data, synchronize, share_all, open_always, normal = 0x0004, 0x00100000, 0x7, 4, 0x80
    handle = _winapi.CreateFile(str(path), append_data | synchronize, share_all, 0, open_always, normal, 0)
    return open(msvcrt.open_osfhandle(handle, os.O_APPEND | os.O_WRONLY), "w", encoding="utf-8")
