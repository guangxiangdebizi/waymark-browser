"""What Windows says about a running process. The PowerShell call is the only platform input: tests pass `runner`.

The upgrade script uses this file too (scripts/windows_process.py). The app asks the same question in the same form
(src/core/platform/win32.ts).
"""
from __future__ import annotations

import base64
import json
import os
from pathlib import PureWindowsPath
import subprocess

# One line without double quotes, which is how it survives the command line; base64, because an account name or a path
# would otherwise come back in the console's code page.
QUERY = "; ".join((
    "$p = Get-CimInstance Win32_Process -Filter 'ProcessId=%d'",
    "if (-not $p) { exit 1 }",
    "$o = Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction SilentlyContinue",
    "$owner = if ($o -and $o.ReturnValue -eq 0) { $o.Domain + '\\' + $o.User } else { $null }",
    "$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name",
    "$started = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') } else { $null }",
    "$facts = @{ image = $p.Name; command = $p.CommandLine; owner = $owner; session = $p.SessionId; me = $me; started = $started }",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress $facts)))",
))


def describe(pid: int, *, runner=subprocess.run) -> dict:
    """{image, command, owner, session, me, started} of a process; empty when Windows does not say.

    `owner` and `me` (the account asking) read DOMAIN\\name. `command` and `owner` are null for a process out of reach.
    `started` is in UTC, to a tenth of a microsecond.
    """
    try:
        done = runner(["powershell", "-NoProfile", "-NonInteractive", "-Command", QUERY % int(pid)], capture_output=True, timeout=30)
        facts = json.loads(base64.b64decode(done.stdout)) if done.returncode == 0 else {}
        return facts if isinstance(facts, dict) else {}
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}


RUNNING = "; ".join((
    "$all = @(Get-CimInstance Win32_Process | ForEach-Object { @{ pid = $_.ProcessId; image = $_.ExecutablePath; command = $_.CommandLine } })",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject $all)))",
))


def running(*, runner=subprocess.run) -> list[dict]:
    """[{pid, image, command}] of every process. Raises RuntimeError when Windows does not say: no answer is not "none".

    `image` (the full path) and `command` are null for a process out of reach.
    """
    try:
        done = runner(["powershell", "-NoProfile", "-NonInteractive", "-Command", RUNNING], capture_output=True, timeout=60)
        found = json.loads(base64.b64decode(done.stdout)) if done.returncode == 0 else None
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise RuntimeError(f"Windows did not list the running processes: {error}") from error
    if not isinstance(found, list) or not found:
        raise RuntimeError("Windows did not list the running processes")
    return found


def elevated(pid: int | None = None) -> bool | None:
    """Whether a process, without `pid` this one, has the rights of an administrator. None: Windows does not say."""
    if os.name != "nt":
        return None
    import ctypes
    from ctypes import wintypes
    system, security = ctypes.WinDLL("kernel32"), ctypes.WinDLL("advapi32")
    system.OpenProcess.restype = system.GetCurrentProcess.restype = wintypes.HANDLE
    process = wintypes.HANDLE(system.GetCurrentProcess() if pid is None else system.OpenProcess(0x1000, False, pid))  # PROCESS_QUERY_LIMITED_INFORMATION
    token, answer, size = wintypes.HANDLE(), wintypes.DWORD(), wintypes.DWORD()
    try:
        if not process or not security.OpenProcessToken(process, 0x0008, ctypes.byref(token)):  # TOKEN_QUERY
            return None
        told = security.GetTokenInformation(token, 20, ctypes.byref(answer), ctypes.sizeof(answer), ctypes.byref(size))  # TokenElevation
        return bool(answer.value) if told else None
    finally:
        for handle in (token, process):
            if handle:
                system.CloseHandle(handle)


# What starts by itself or with a click: the scheduled tasks, the shortcuts and the entries for a sign-in.
STARTERS = "; ".join((
    "$ErrorActionPreference = 'Stop'",
    "function Words($of) { ($of | Where-Object { $_ }) -join ' ' }",
    "$all = @(Get-ScheduledTask | ForEach-Object { $_.Actions } | ForEach-Object { Words($_.Execute, $_.Arguments, $_.WorkingDirectory) })",
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$start = @('Startup', 'CommonStartup' | ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ })",
    "$places = $start + @('Desktop', 'CommonDesktopDirectory', 'Programs', 'CommonPrograms' | ForEach-Object { [Environment]::GetFolderPath($_) } | Where-Object { $_ }) + @($env:APPDATA + '\\Microsoft\\Internet Explorer\\Quick Launch')",
    "$all += @(Get-ChildItem -LiteralPath $start -File | ForEach-Object { $_.FullName })",
    "$shell = New-Object -ComObject WScript.Shell",
    "$all += @(Get-ChildItem -LiteralPath $places -Filter *.lnk -Recurse | ForEach-Object { $link = $shell.CreateShortcut($_.FullName); Words($link.TargetPath, $link.Arguments, $link.WorkingDirectory) })",
    "$all += @('HKCU:', 'HKLM:' | ForEach-Object { Get-Item ($_ + '\\Software\\Microsoft\\Windows\\CurrentVersion\\Run') } | ForEach-Object { $key = $_; $key.GetValueNames() | ForEach-Object { [string]$key.GetValue($_) } })",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject @($all | ForEach-Object { [string]$_ }))))",
))


def starters(*, runner=subprocess.run) -> list[str]:
    """What the scheduled tasks, shortcuts and sign-in entries of this account run, as text. Raises RuntimeError when Windows does not say."""
    try:
        done = runner(["powershell", "-NoProfile", "-NonInteractive", "-Command", STARTERS], capture_output=True, timeout=120)
        found = json.loads(base64.b64decode(done.stdout)) if done.returncode == 0 else None
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise RuntimeError(f"Windows did not list its scheduled tasks and shortcuts: {error}") from error
    if not isinstance(found, list):
        raise RuntimeError("Windows did not list its scheduled tasks and shortcuts")
    return [text for text in found if isinstance(text, str)]


def children_without_windows() -> None:
    """For a process without a console, which pythonw.exe from Task Scheduler is: the programs it starts open no window.

    Windows gives each node, tasklist or powershell a console window of its own there, in front of what the person is doing.
    The one place where all of them pass is Popen; run() and check_output() go through it.
    """
    if os.name != "nt":
        return
    import ctypes
    if ctypes.windll.kernel32.GetConsoleCP():
        return

    class Popen(subprocess.Popen):
        def __init__(self, *args, creationflags=0, **options):
            said = creationflags & (subprocess.CREATE_NEW_CONSOLE | subprocess.DETACHED_PROCESS)
            super().__init__(*args, creationflags=creationflags | (0 if said else subprocess.CREATE_NO_WINDOW), **options)
    subprocess.Popen = Popen


def desktop_process(facts: dict) -> bool | None:
    """Whether this process hosts the desktop app: True, False for the server, None when it cannot be told.

    Electron hosts the desktop app. Node hosts the server, or the desktop through a launcher that lies in dist/app.
    """
    image = PureWindowsPath(facts.get("image") or "").stem.lower()
    if image == "electron":
        return True
    command = (facts.get("command") or "").replace("\\", "/").lower()
    if "dist/app/" in command:
        return True
    return False if image == "node" and "dist/index.js" in command else None


def foreign_owner(facts: dict) -> str | None:
    """The signed-in account a process belongs to when it is not the one asking; None for our own or an unknown one.

    Session 0 holds services: nobody is signed in there, so nothing can be started "in their session".
    """
    owner, me = facts.get("owner"), facts.get("me")
    return owner if owner and me and facts.get("session") and owner.casefold() != me.casefold() else None
