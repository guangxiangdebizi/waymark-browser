"""Which program runs a command (#319, #374): the one that is still there for the next command, not the steps between it and us.

A command line names itself by the process that started it. On Windows that is often a process made for this one command:
the launcher `waymark.exe`, the redirector of a virtual environment, `cmd /c waymark ...`, or the copy of itself that Git
Bash makes for every command. Whoever takes one of these for the caller sees a new visitor each time. So those are passed
over, and the caller is named by its number and the moment it started, because numbers are used again.

Nothing is asked of another program: the list of processes is read here, in a few milliseconds.
"""
from __future__ import annotations

import ctypes
import hashlib
import os
import re
import socket
import subprocess
import sys
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path, PureWindowsPath
from typing import Callable, Mapping, Optional

IS_WINDOWS = os.name == "nt"
# How far up the callers of a caller are told. Two programs belong together when one started the other.
DEPTH = 16


@dataclass(frozen=True)
class Process:
    pid: int
    parent: int
    image: str = ""


@dataclass(frozen=True)
class Caller:
    pid: int
    started: Optional[str]
    above: tuple[int, ...] = ()

    @property
    def session(self) -> str:
        return f"terminal-{self.pid}" + (f"-{self.started}" if self.started else "")

    @property
    def header(self) -> str:
        """The caller and what started it, and the computer these numbers belong to: elsewhere they name other programs."""
        return f"{'.'.join(str(pid) for pid in (self.pid, *self.above))}@{computer()}"


def computer() -> str:
    """The same words as `thisComputer` in src/core/callers.ts. A Linux inside Windows has the same name and other processes."""
    system = sys.platform if sys.platform in ("win32", "darwin") else "linux"
    return f"{system}/{hashlib.sha256(socket.gethostname().lower().encode()).hexdigest()[:12]}"


_ONE_COMMAND = re.compile(r"""(?:^|[\\/"'\s&(])waymark(?:\.exe|\.cmd|\.bat)?["']?(?:\s|$)|\bwaymark_browser\b""", re.I)


def _made_for_us(child: Process, parent: Process, command: Callable[[int], Optional[str]], above: Optional[Process], own_python: str) -> bool:
    """Whether `parent` exists only to start `child`, which is us or already known to be such a step."""
    name = PureWindowsPath(parent.image).name.lower()
    if name in ("waymark.exe", "waymark-browser.exe"):
        return True
    if name in ("python.exe", "pythonw.exe", "py.exe"):
        # The python.exe of a virtual environment starts the real one with the same words. A script that calls us has its own.
        return name == own_python.lower() and _ONE_COMMAND.search(command(parent.pid) or "") is not None
    if name == "cmd.exe":
        said = command(parent.pid) or ""
        words = re.split(r"\s/[a-z]*[ck]\s", said, maxsplit=1, flags=re.I)
        # `cmd /c daily.cmd` is a job of its own, however many commands are in it.
        return len(words) == 2 and _ONE_COMMAND.search(words[1]) is not None and not re.search(r"\s/[a-z]*k\s", said, re.I)
    if name in ("bash.exe", "sh.exe", "zsh.exe", "dash.exe") and above and PureWindowsPath(above.image).name.lower() == name:
        said = command(parent.pid)
        return said is not None and said == command(above.pid)
    return False


def find(me: int, table: Mapping[int, Process], command: Callable[[int], Optional[str]], started: Callable[[int], Optional[str]],
         own_python: str = "python.exe") -> Caller:
    """The caller of process `me` in a list of processes."""
    child = table.get(me) or Process(me, 0)
    while (parent := table.get(child.parent)) and parent.pid != child.pid and _made_for_us(child, parent, command, table.get(parent.parent), own_python):
        child = parent
    above, seen, at = [], {me, child.parent}, table.get(child.parent)
    while at and at.parent and at.parent not in seen and at.parent in table and len(above) < DEPTH:
        above.append(at.parent)
        seen.add(at.parent)
        at = table.get(at.parent)
    return Caller(child.parent, started(child.parent), tuple(above))


# ------------------------------------------------------------------------------------------------ what the systems say
def _windows_table() -> dict[int, Process]:
    from ctypes import wintypes

    class Entry(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD), ("heap", ctypes.c_size_t), ("module", wintypes.DWORD),
                    ("threads", wintypes.DWORD), ("parent", wintypes.DWORD), ("base", ctypes.c_long), ("flags", wintypes.DWORD), ("image", ctypes.c_wchar * 260)]

    api = _kernel()
    api.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    api.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    for step in (api.Process32FirstW, api.Process32NextW):
        step.argtypes = [wintypes.HANDLE, ctypes.POINTER(Entry)]
    handle = api.CreateToolhelp32Snapshot(2, 0)  # TH32CS_SNAPPROCESS
    if handle in (None, ctypes.c_void_p(-1).value):
        return {}
    try:
        entry, found = Entry(), {}
        entry.size = ctypes.sizeof(Entry)
        more = api.Process32FirstW(handle, ctypes.byref(entry))
        while more:
            found[entry.pid] = Process(entry.pid, entry.parent, entry.image)
            more = api.Process32NextW(handle, ctypes.byref(entry))
        return found
    finally:
        api.CloseHandle(handle)


def _kernel():
    from ctypes import wintypes
    api = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    api.OpenProcess.restype = wintypes.HANDLE
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    return api


def _windows_command(pid: int) -> Optional[str]:
    """The command line of a process of this account; None for one out of reach."""
    from ctypes import wintypes

    class Text(ctypes.Structure):
        _fields_ = [("length", wintypes.USHORT), ("most", wintypes.USHORT), ("at", ctypes.c_void_p)]

    api = _kernel()
    handle = api.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        ask = ctypes.WinDLL("ntdll").NtQueryInformationProcess  # type: ignore[attr-defined]
        ask.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.ULONG, ctypes.POINTER(wintypes.ULONG)]
        room, used = ctypes.create_string_buffer(66_000), wintypes.ULONG()  # a command line has 32,767 characters at most
        if ask(handle, 60, room, len(room), ctypes.byref(used)):  # ProcessCommandLineInformation
            return None
        text = Text.from_buffer(room)
        return ctypes.wstring_at(text.at, text.length // 2) if text.at else ""
    finally:
        api.CloseHandle(handle)


def _windows_started(pid: int) -> Optional[str]:
    from ctypes import wintypes
    api = _kernel()
    handle = api.OpenProcess(0x1000, False, pid)
    if not handle:
        return None
    try:
        times = [wintypes.FILETIME() for _ in range(4)]
        api.GetProcessTimes.argtypes = [wintypes.HANDLE, *[ctypes.POINTER(wintypes.FILETIME)] * 4]
        if not api.GetProcessTimes(handle, *map(ctypes.byref, times)):
            return None
        return format((times[0].dwHighDateTime << 32 | times[0].dwLowDateTime) // 10_000_000, "x")
    finally:
        api.CloseHandle(handle)


def _linux_process(pid: int) -> Optional[tuple[Process, str]]:
    try:
        name, _, rest = Path(f"/proc/{pid}/stat").read_text(errors="replace").rpartition(")")
        fields = rest.split()
        return Process(pid, int(fields[1]), name.partition("(")[2]), format(int(fields[19]), "x")
    except (OSError, ValueError, IndexError):
        return None


def _posix_caller() -> Caller:
    """The shell of macOS and Linux starts the command itself, so its parent is the caller."""
    parent = os.getppid()
    if sys.platform.startswith("linux"):
        table, at = {}, os.getpid()
        while at and at not in table and len(table) < DEPTH + 2 and (found := _linux_process(at)):
            table[at] = found[0]
            at = found[0].parent
        return find(os.getpid(), table, lambda _pid: None, lambda pid: (_linux_process(pid) or (None, None))[1])
    try:
        rows = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True, timeout=5).stdout.split("\n")
        table = {int(pid): Process(int(pid), int(above)) for pid, above in (row.split() for row in rows if len(row.split()) == 2)}
        began = subprocess.run(["ps", "-o", "lstart=", "-p", str(parent)], capture_output=True, text=True, timeout=5).stdout
        return find(os.getpid(), table, lambda _pid: None, lambda _pid: re.sub(r"\D", "", began) or None)
    except (OSError, ValueError, subprocess.SubprocessError):
        return Caller(parent, None)


@lru_cache(maxsize=1)
def caller() -> Caller:
    """Who runs this command. What cannot be found out leaves the parent process, as it was before."""
    try:
        if not IS_WINDOWS:
            return _posix_caller()
        table = _windows_table()
        return find(os.getpid(), table, _windows_command, _windows_started, PureWindowsPath(sys.executable).name) if os.getpid() in table else Caller(os.getppid(), None)
    except (OSError, AttributeError, ValueError):
        return Caller(os.getppid(), None)
