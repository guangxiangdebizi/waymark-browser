"""What a run leaves on disk: a lock while it works, and a receipt from its first moment on (#141)."""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path

KEPT = 50


class Lock:
    """A file the operating system locks for this process. A process that dies holds nothing, so no lock can be stale."""

    def __init__(self, path: Path) -> None:
        self.path, self.file = path, None

    def take(self) -> bool:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        file = open(self.path, "a+b")
        try:
            if os.name == "nt":
                import msvcrt
                file.seek(0)
                msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            file.close()
            return False
        self.file = file
        return True

    def free(self) -> None:
        if self.file:
            self.file.close()  # which unlocks it
            self.file = None


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def job_key(name: str, what: str) -> str:
    """A folder name for one job: readable, and different for two jobs of one name."""
    readable = re.sub(r"[^\w.-]+", "-", name).strip("-.")[:40] or "job"
    return f"{readable}-{hashlib.sha256(f'{name} {what}'.encode()).hexdigest()[:8]}"


class Receipt:
    """One run, as JSON. Written when it starts and after every step, whole or not at all."""

    def __init__(self, folder: Path, data: dict) -> None:
        self.data = data
        self.path = folder / f"{datetime.now(timezone.utc):%Y%m%d-%H%M%S-%f}-{data['run'][:8]}.json"  # sorts by time

    def write(self, **more) -> None:
        self.data.update(more)
        write_whole(self.path, self.data)


def write_whole(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
    try:
        with os.fdopen(handle, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, indent=2)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


def read(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) and data.get("run") else None
    except (OSError, ValueError):
        return None


def receipts(folder: Path) -> list[Path]:
    return sorted(folder.glob("2*.json"))


def last_receipt(folder: Path) -> dict | None:
    return next((data for path in reversed(receipts(folder)) if (data := read(path))), None)


def close_dead(folder: Path, end_left) -> list[dict]:
    """Receipts of runs that have a start and no end. The caller holds the job's lock, so whoever wrote them is gone."""
    dead = []
    for path in receipts(folder):
        data = read(path)
        if data and not data.get("ended"):
            data.update(ended=now(), outcome="died", code="DIED", left=end_left(data["run"]),
                        message=f"The run started at {data.get('started')} and nothing recorded its end: it was killed, or the computer went down, while it was {data.get('step', 'starting')}.")
            write_whole(path, data)
            dead.append(data)
    for path in receipts(folder)[:-KEPT]:
        path.unlink(missing_ok=True)
    return dead
