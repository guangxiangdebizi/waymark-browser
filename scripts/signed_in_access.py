"""Whether the signed-in account can read and run files that an administrator may have made (#460).

An elevated process may open everything, so that it can read a release says nothing about the desktop that has to start it.
This looks with the rights that the same account has without its administrator's ones, by opening the files, and changes none.
"""
from __future__ import annotations

import contextlib
import ctypes
import os
from pathlib import Path
from typing import Iterable

ADMINISTRATORS = "S-1-5-32-544"
READ_AND_EXECUTE = 0x80000000 | 0x20000000


@contextlib.contextmanager
def without(groups: tuple[str, ...]):
    """In here this thread has the rights of its account less what these SIDs give it."""
    from ctypes import wintypes
    system, security = ctypes.WinDLL("kernel32", use_last_error=True), ctypes.WinDLL("advapi32", use_last_error=True)

    class Sid(ctypes.Structure):
        _fields_ = [("sid", ctypes.c_void_p), ("attributes", wintypes.DWORD)]

    def must(done):
        if not done:
            raise ctypes.WinError(ctypes.get_last_error())
    system.GetCurrentProcess.restype = wintypes.HANDLE
    system.LocalFree.argtypes = [ctypes.c_void_p]
    own, less, denied = wintypes.HANDLE(), wintypes.HANDLE(), (Sid * len(groups))()
    try:
        for entry, text in zip(denied, groups):
            must(security.ConvertStringSidToSidW(text, ctypes.byref(entry, Sid.sid.offset)))
        must(security.OpenProcessToken(wintypes.HANDLE(system.GetCurrentProcess()), 0x000B, ctypes.byref(own)))  # assign, duplicate, query
        # 1: no privileges either. The one for backups reads past every permission.
        must(security.CreateRestrictedToken(own, 1, len(groups), denied, 0, None, 0, None, ctypes.byref(less)))
        must(security.ImpersonateLoggedOnUser(less))
        try:
            yield
        finally:
            must(security.RevertToSelf())
    finally:
        for handle in (own, less):
            if handle:
                system.CloseHandle(handle)
        for entry in denied:
            system.LocalFree(entry.sid)


def unreadable(paths: Iterable[Path], groups: tuple[str, ...] = (ADMINISTRATORS,)) -> Path | None:
    """The first of these files and folders that the account cannot open to read and to run; None when it can open all."""
    if os.name != "nt":
        return next((path for path in paths if not os.access(path, os.R_OK)), None)
    import _winapi
    with without(groups):
        for path in paths:
            try:
                # Shared with everybody, an existing one only, and folders too.
                _winapi.CloseHandle(_winapi.CreateFile(str(path), READ_AND_EXECUTE, 7, 0, 3, 0x02000000, 0))
            except OSError:
                return path
    return None
