"""The processes of one run: start them, list what is left of them, end only those; and the memory this computer has free.

A run's first process carries the run's ID in its environment, which children inherit, and leads a session of its own.
On Windows a job object holds them all instead, and closing it ends them, so nothing outlives a runner that was killed. Processes are listed here,
in this process: asking PowerShell took 90 seconds on a busy PC and once cost a run its receipt (#141).
"""
from __future__ import annotations

import ctypes
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

RUN_ID = "WAYMARK_RUN_ID"
IS_WINDOWS = os.name == "nt"


def _related(rows: list[tuple[int, int, int, bool, str]], group: int | None) -> list[dict]:
    """The marked processes, those of the group the run started, and all their children. Rows: pid, parent, group, marked, command."""
    mine = {pid for pid, _, held, marked, _ in rows if marked or (group and held == group)}
    while more := {pid for pid, parent, *_ in rows if parent in mine} - mine:
        mine |= more
    return [{"pid": pid, "command": command[:200]} for pid, _, _, _, command in rows if pid in mine and pid != os.getpid()]


def _linux(run_id: str, group: int | None = None, proc: Path = Path("/proc")) -> list[dict]:
    """A Chromium renderer writes its title over its environment, so the mark alone would miss it."""
    mark, rows = f"{RUN_ID}={run_id}".encode(), []
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            state, parent, _, session = (entry / "stat").read_text(errors="replace").rpartition(")")[2].split()[:4]
            if state == "Z":
                continue  # ended already; its parent has not asked how
            command = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace").strip()
        except (OSError, ValueError):
            continue  # it ended while we looked
        try:
            marked = mark in (entry / "environ").read_bytes().split(b"\0")
        except OSError:
            marked = False  # somebody else's, or closed to us like the sandboxed ones
        rows.append((int(entry.name), int(parent), int(session), marked, command))
    return _related(rows, group)


def _ps(run_id: str, group: int | None = None, runner=subprocess.run) -> list[dict]:
    """macOS: ps shows the environment of the caller's own processes behind the command."""
    out = runner(["ps", "-axEww", "-o", "pid=,ppid=,pgid=,command="], capture_output=True, text=True, errors="replace", timeout=20).stdout
    marked = re.compile(rf"(?:^|\s){RUN_ID}={re.escape(run_id)}(?:\s|$)")
    lines = [line.split(None, 3) for line in out.splitlines() if len(line.split(None, 3)) == 4]
    return _related([(int(pid), int(parent), int(held), bool(marked.search(rest)), re.split(r"\s[A-Z_]+=", rest)[0]) for pid, parent, held, rest in lines], group)


class _WindowsJob:
    """A job object that ends its processes when its last handle closes, which the end of this process does too."""

    def __init__(self) -> None:
        from ctypes import wintypes
        size, count = ctypes.c_size_t, ctypes.c_uint64

        class Basic(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64), ("LimitFlags", wintypes.DWORD),
                        ("MinimumWorkingSetSize", size), ("MaximumWorkingSetSize", size), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", size), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

        class Extended(ctypes.Structure):
            _fields_ = [("Basic", Basic), ("Io", count * 6), ("ProcessMemoryLimit", size), ("JobMemoryLimit", size),
                        ("PeakProcessMemoryUsed", size), ("PeakJobMemoryUsed", size)]

        api = self.api = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
        api.CreateJobObjectW.restype = wintypes.HANDLE
        api.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
        api.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
        api.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD, wintypes.LPVOID]
        api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        api.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        self.handle = api.CreateJobObjectW(None, None)
        limits = Extended()
        limits.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.handle or not api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise OSError(ctypes.get_last_error(), "Windows gave no job object")  # type: ignore[attr-defined]

    def take(self, process: subprocess.Popen) -> None:
        if not self.api.AssignProcessToJobObject(self.handle, int(process._handle)):  # type: ignore[attr-defined]
            raise OSError(ctypes.get_last_error(), "Windows did not put the browser into the run's job object")  # type: ignore[attr-defined]

    def pids(self) -> list[int]:
        most = 1024

        class Listed(ctypes.Structure):
            _fields_ = [("Assigned", ctypes.c_uint32), ("InList", ctypes.c_uint32), ("Ids", ctypes.c_size_t * most)]

        listed = Listed()
        if not self.api.QueryInformationJobObject(self.handle, 3, ctypes.byref(listed), ctypes.sizeof(listed), None):
            return []
        return [int(pid) for pid in listed.Ids[: listed.InList]]

    def end(self) -> None:
        self.api.TerminateJobObject(self.handle, 1)


def left_of(run_id: str, group: int | None = None) -> list[dict]:
    """
    The processes a run started that still run. `group` is the session its first process leads, known only while that
    is certain: its number may belong to another program by now. Windows has none once the runner is gone (_WindowsJob).
    """
    if IS_WINDOWS:
        return []
    return (_linux if sys.platform.startswith("linux") else _ps)(run_id, group)


class RunProcesses:
    """What one run started."""

    def __init__(self, run_id: str) -> None:
        self.run_id = run_id
        self.process: subprocess.Popen | None = None
        self.job = _WindowsJob() if IS_WINDOWS else None

    def start(self, command: list, cwd: Path, env: dict, log) -> subprocess.Popen:
        # The browser holds the other end of its standard input: when this process is gone, however that came about, it closes.
        options: dict = {"creationflags": 0x00000200 | 0x08000000} if IS_WINDOWS else {"start_new_session": True}  # own group, no console
        self.process = subprocess.Popen(command, cwd=cwd, env={**env, RUN_ID: self.run_id}, stdin=subprocess.PIPE,
                                        stdout=log, stderr=subprocess.STDOUT, **options)
        if self.job:
            self.job.take(self.process)
        return self.process

    def left(self) -> list[dict]:
        if self.process:
            self.process.poll()
        return [{"pid": pid} for pid in self.job.pids()] if self.job else left_of(self.run_id, self.process.pid if self.process else None)

    def end(self, patience: float = 5) -> list[dict]:
        """Ends what is left and says what would not go."""
        if self.job:
            self.job.end()
        return end_all(self.left, patience)


def end_all(left, patience: float = 5) -> list[dict]:
    """Asks each process to end, then makes it. `left` lists them, so that a child born meanwhile is found too."""
    for sign in (signal.SIGTERM, getattr(signal, "SIGKILL", signal.SIGTERM)):
        deadline = time.monotonic() + patience
        while found := left():
            for entry in found:
                try:
                    if not IS_WINDOWS:
                        os.kill(entry["pid"], sign)
                except OSError:
                    pass
            if time.monotonic() > deadline:
                break
            time.sleep(0.2)
        else:
            return []
    return left()


def free_mb() -> int | None:
    """Memory that programs can still have, in MB; None where the system does not say."""
    try:
        if IS_WINDOWS:
            class Status(ctypes.Structure):
                _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32)] + [(name, ctypes.c_uint64) for name in ("total", "free", "a", "b", "c", "d", "e")]

            status = Status()
            status.length = ctypes.sizeof(status)
            return status.free // 2**20 if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)) else None  # type: ignore[attr-defined]
        if sys.platform.startswith("linux"):
            return int(re.search(r"^MemAvailable:\s+(\d+) kB", Path("/proc/meminfo").read_text(), re.M).group(1)) // 1024  # type: ignore[union-attr]
        text = subprocess.run(["vm_stat"], capture_output=True, text=True, timeout=10).stdout
        page = int(re.search(r"page size of (\d+)", text).group(1))  # type: ignore[union-attr]
        pages = sum(int(count) for count in re.findall(r"^Pages (?:free|inactive|speculative|purgeable):\s+(\d+)", text, re.M))
        return pages * page // 2**20
    except (OSError, AttributeError, ValueError, subprocess.SubprocessError):
        return None
