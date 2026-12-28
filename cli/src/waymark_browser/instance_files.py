"""The instance entry writer, shared by the CLI, rollout and in-place updater."""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile

# Profiles without a proxy of their own leave through these (src/browser/engine/ExternalEngines.ts).
PROXY_VARIABLES = ("HTTP_PROXY", "HTTPS_PROXY")
CLEAN_ENV_PREFIXES = ("WAYMARK_", "AGENT_BROWSER_", "ELECTRON_", "PYTHONPATH", "NODE_OPTIONS")


def write(path, data):
    if not isinstance(data, bytes):
        data = (json.dumps(data, indent=2) + "\n").encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temporary = Path(f.name)
    try:
        with temporary.open("wb") as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def _batch_escape(value: str) -> str:
    if any(char in value for char in ['"', '\r', '\n', '\x00']):
        raise ValueError("Invalid character in a launch parameter")
    return value.replace("%", "%%")


def startup_logs(log_path: Path) -> list[Path]:
    """The names a start may write its output to: startup.log, startup-2.log, …"""
    return [log_path, *(item for item in log_path.parent.glob(f"{log_path.stem}-*{log_path.suffix}")
                        if item.stem[len(log_path.stem) + 1:].isdigit())]


def write_launch_script(app: Path, exe: str | Path, entry: str | Path, env: dict[str, str], log_path: Path,
                        script: Path | None = None, args: tuple[str, ...] = ()) -> Path:
    script = script or app / "launch-detached.cmd"
    clear_keys = sorted({
        "ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "PYTHONPATH",
        *(k for k in os.environ if k.upper().startswith(CLEAN_ENV_PREFIXES) and k not in env),
        # Whoever runs it later may have an exit in their shell. One that the instance does not have is not to become its own (#360).
        *(name for name in PROXY_VARIABLES if name not in {k.upper() for k in env}),
    })
    lines = ["@echo off", "setlocal DisableDelayedExpansion", "chcp 65001 >nul", f'cd /d "{_batch_escape(str(app))}"']
    for key in clear_keys:
        if key not in env:
            lines.append(f'set "{key}="')
    # Whatever of Waymark's the caller set for this instance; clean_env() keeps the caller's own variables out of `env`.
    lines += [f'set "{key}={_batch_escape(str(env[key]))}"' for key in sorted(env) if key.upper().startswith(("WAYMARK_", *PROXY_VARIABLES))]
    # A browser that outlives its Waymark inherited the handle cmd opened the log with, and cmd shares that with no other
    # writer. Writing to the same name then ends the script before Waymark starts, so it takes the first name that is free.
    # Only advance past an existing file. If a new one cannot be created the folder is not writable.
    next_log = _batch_escape(str(log_path.with_suffix(""))) + "-%INDEX%" + _batch_escape(log_path.suffix)
    lines += [f'for %%L in ("{_batch_escape(str(log_path))}") do set "LOG=%%~L"', 'set "INDEX=1"', ':trylog',
              '2>nul (>>"%LOG%" (call )) && goto logready', 'if not exist "%LOG%" goto nolog',
              'set /a INDEX+=1 >nul', f'set "LOG={next_log}"', 'goto trylog', ':nolog', 'set "LOG=NUL"', ':logready']
    words = " ".join(f'"{_batch_escape(str(word))}"' for word in (exe, *args, entry))
    lines.append(f'{words} >> "%LOG%" 2>&1 < NUL')
    write(script, ("\r\n".join(lines) + "\r\n").encode("utf-8"))
    return script
