"""What Windows says about a running process: the CLI's own module, so there is one way to ask.

Loaded by its path: these scripts run from an unpacked release, next to a CLI of another version that may be installed.
"""
from __future__ import annotations

import importlib.util
from pathlib import Path



def _cli_module(name: str):
    spec = importlib.util.spec_from_file_location(f"waymark_{name}", Path(__file__).resolve().parents[1] / "cli" / "src" / "waymark_browser" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_module = _cli_module("windows_process")
environment = _cli_module("windows_environment").environment
QUERY, describe, desktop_process, foreign_owner = _module.QUERY, _module.describe, _module.desktop_process, _module.foreign_owner
running, elevated, starters = _module.running, _module.elevated, _module.starters
