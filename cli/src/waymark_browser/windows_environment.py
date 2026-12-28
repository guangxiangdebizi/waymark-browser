"""The environment a running process was started with, as Windows keeps it (#208).

An upgrade needs it: settings such as WAYMARK_KEY_BACKEND may exist nowhere else than in the process that is about to be
closed, and no older release can be asked for them. Windows offers no call for it, so this reads the block that the
process itself uses: PEB -> ProcessParameters -> Environment. The three offsets are those of 64-bit Windows; they have
been the same since Vista, and debuggers and process viewers rely on them.
"""
from __future__ import annotations

import ctypes
import os
import struct

PROCESS_QUERY_INFORMATION, PROCESS_VM_READ = 0x0400, 0x0010
PARAMETERS, ENVIRONMENT, ENVIRONMENT_SIZE = 0x20, 0x80, 0x3F0
# A block is some kilobytes. More than this means that the offsets did not lead to one.
UNLIKELY = 16 * 1024 * 1024


def parse(block: bytes) -> dict[str, str]:
    """{NAME: value} from NAME=value strings, each ended by a zero and all by another. Names in capitals, as Windows compares them."""
    found = {}
    for line in block.decode("utf-16-le", "replace").split("\0"):
        if not line:
            break
        name, sign, value = line.partition("=")
        if name and sign:  # "=C:=C:\\work" is how cmd remembers folders, and no variable
            found[name.upper()] = value
    return found


def environment(pid: int) -> dict[str, str] | None:
    """None when it cannot be read: another account's process without administrator rights, a 32-bit one, or it is gone."""
    if os.name != "nt" or ctypes.sizeof(ctypes.c_void_p) != 8:
        return None
    kernel, native = ctypes.WinDLL("kernel32", use_last_error=True), ctypes.WinDLL("ntdll")
    kernel.OpenProcess.restype = ctypes.c_void_p
    kernel.OpenProcess.argtypes = (ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong)
    kernel.CloseHandle.argtypes = (ctypes.c_void_p,)
    kernel.ReadProcessMemory.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t))
    native.NtQueryInformationProcess.argtypes = (ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong, ctypes.c_void_p)
    handle = kernel.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid)
    if not handle:
        return None

    def read(address: int, size: int) -> bytes:
        buffer, done = ctypes.create_string_buffer(size), ctypes.c_size_t()
        if not address or not kernel.ReadProcessMemory(handle, address, buffer, size, ctypes.byref(done)) or done.value != size:
            raise OSError("not readable")
        return buffer.raw

    def number(address: int) -> int:
        return struct.unpack("<Q", read(address, 8))[0]

    try:
        wow = ctypes.c_void_p()  # ProcessWow64Information: not null for a 32-bit process, which keeps its own block elsewhere
        if native.NtQueryInformationProcess(handle, 26, ctypes.byref(wow), 8, None) or wow.value:
            return None
        basic = (ctypes.c_void_p * 6)()  # ProcessBasicInformation: the second field is the address of the PEB
        if native.NtQueryInformationProcess(handle, 0, ctypes.byref(basic), ctypes.sizeof(basic), None):
            return None
        parameters = number((basic[1] or 0) + PARAMETERS)
        size = number(parameters + ENVIRONMENT_SIZE)
        return parse(read(number(parameters + ENVIRONMENT), size)) if 0 < size < UNLIKELY else None
    except OSError:
        return None
    finally:
        kernel.CloseHandle(handle)
