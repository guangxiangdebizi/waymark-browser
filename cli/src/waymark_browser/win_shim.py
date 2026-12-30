"""Win11 Smart App Control (WinError 4551) self-healing shim for waymark CLI (#88)."""
from __future__ import annotations

import contextlib, os, shutil, subprocess, sys
from pathlib import Path

from .whole_file import new_beside

SAC_WINERROR = 4551


def is_sac_error(error: BaseException) -> bool:
    return isinstance(error, OSError) and getattr(error, "winerror", None) == SAC_WINERROR


def write_cmd_shim(directory: Path, python_exe: str = sys.executable) -> Path:
    shim = directory / "waymark.cmd"
    python = str(python_exe).replace("%", "%%")
    if not python.isascii():
        # cmd reads the file in the code page of the console it runs in. The usual place of Python, below C:\Users\Jörg, is
        # therefore named from the folder of this file, which cmd knows by itself.
        with contextlib.suppress(ValueError):  # on another drive
            python = "%~dp0" + os.path.relpath(python_exe, directory).replace("%", "%%")
    body = f'@echo off\r\n"{python}" -m waymark_browser %*\r\n'.encode("utf-8")
    directory.mkdir(parents=True, exist_ok=True)
    stream, temporary = new_beside(shim)
    try:
        with stream:
            stream.write(body)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, shim)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    return shim


def heal_sac_exe(exe_path: Path, python_exe: str = sys.executable) -> Path:
    blocked = exe_path.parent / f"{exe_path.name.lower()}.sac-blocked"
    if exe_path.exists():
        os.replace(exe_path, blocked)
    return write_cmd_shim(exe_path.parent, python_exe)


def find_waymark_command(command: str | Path | None = None, python_exe: str = sys.executable) -> Path | None:
    if command:
        return Path(command)
    found = shutil.which("waymark")
    if found:
        return Path(found)
    py_dir = Path(python_exe).resolve().parent
    return next((p for p in (py_dir / "waymark.exe", py_dir / "Scripts" / "waymark.exe", py_dir / "waymark.cmd") if p.is_file()), None)


def ensure_waymark_command(
    command: str | Path | None = None, *, python_exe: str = sys.executable, runner=subprocess.run, windows: bool | None = None
) -> tuple[str | None, bool]:
    is_win = (os.name == "nt") if windows is None else windows
    target = find_waymark_command(command, python_exe)
    if not is_win or target is None:
        return (str(target) if target else None), False
    try:
        runner([str(target), "--version"], capture_output=True, text=True, timeout=15)
        return str(target), False
    except OSError as error:
        if is_sac_error(error) and target.suffix.lower() == ".exe":
            return str(heal_sac_exe(target, python_exe)), True
        return str(target), False
    except subprocess.SubprocessError:
        return str(target), False


def doctor_shim_row(
    command: str | Path | None = None, *, python_exe: str = sys.executable, runner=subprocess.run, windows: bool | None = None
) -> list[tuple[str, str, bool]]:
    try:
        resolved, repaired = ensure_waymark_command(command, python_exe=python_exe, runner=runner, windows=windows)
    except OSError as error:
        return [("CLI shim", f"SAC blocked waymark.exe (WinError {SAC_WINERROR}) and repair failed: {error}", False)]
    return [("CLI shim", f"repaired SAC block (WinError {SAC_WINERROR}) -> {resolved}", True)] if repaired else []
