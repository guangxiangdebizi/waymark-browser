"""Installed Windows copies (#293). Remember the name, never a versioned executable."""
from __future__ import annotations

import json
import os
from pathlib import Path

from .client import WaymarkError

COPIES = r"Software\Waymark\Installations"
UNINSTALL = r"Software\Microsoft\Windows\CurrentVersion\Uninstall"


def names() -> list[str]:
    if os.name != "nt" or os.environ.get("WAYMARK_HOME"):
        return []
    import winreg
    found = {"Waymark"}  # includes the default copy installed before #293
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, COPIES) as key:
            found.update(winreg.EnumValue(key, i)[0] for i in range(winreg.QueryInfoKey(key)[1]))
    except OSError:
        pass
    return sorted(found)


def folders(name: str) -> tuple[Path, Path]:
    import winreg
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, UNINSTALL + "\\" + name) as key:
        return tuple(Path(winreg.QueryValueEx(key, item)[0]) for item in ("AppDir", "DataFolder"))


def resolve(name: str):
    try:
        release, data = folders(name)
        exe, entry = release / "node_modules/electron/dist/electron.exe", release / "dist/app/electron-main.js"
        port = json.loads((data / "config.json").read_text(encoding="utf-8-sig"))["server"]["port"]
        if (type(port) is int and 0 < port <= 65535 and exe.is_file() and entry.is_file()
                and release.is_absolute() and data.is_absolute() and (release.parent / "install.ini").is_file()):
            return port, [str(exe), str(entry), "--waymark-inprocess", "--waymark-data=" + str(data)], release
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return None


def targets():
    for name in names():
        found = resolve(name)
        if found:
            yield {"port": found[0], "installed": name}


def launch(target: dict):
    found = resolve(target["installed"])
    if not found or found[0] != target["port"]:
        raise WaymarkError("Installed copy missing or its port changed. Run waymark service install again.", code="USAGE")
    return found[1:]
