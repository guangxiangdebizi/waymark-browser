"""Text and JSON a command reads from a file or stdin instead of its arguments.

PowerShell drops the inner double quotes of an argument like '{"page": 2}' when it starts a native program, and reads
@name as splatting, so inline JSON and @FILE both break there. Every command that takes JSON or long text therefore
also takes a file, and `-` for stdin, decoded the same way: UTF-8, UTF-8 with BOM, or UTF-16 with BOM (what
Windows PowerShell 5's > and Out-File write).
"""
from __future__ import annotations

import codecs
import json
import os
import re
import subprocess
import sys
from typing import Any

POWERSHELL_HINT = "PowerShell drops the inner quotes of inline JSON and reads @name as splatting: save the JSON to a file and pass --file FILE, or pipe it in with --file -"


def read_text(path: str) -> str:
    """A file's text (- is stdin), UTF-8 with or without BOM or UTF-16 with BOM."""
    data = sys.stdin.buffer.read() if path == "-" and hasattr(sys.stdin, "buffer") else None
    if data is None:
        if path == "-":
            return sys.stdin.read()
        try:
            with open(path, "rb") as handle:
                data = handle.read()
        except OSError as error:
            raise SystemExit(f"cannot read {path}: {error.strerror or error}")
    try:
        return data.decode("utf-16" if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else "utf-8-sig")
    except UnicodeDecodeError as error:
        # Notepad's ANSI and Set-Content of Windows PowerShell write the code page of the computer, such as GBK.
        raise SystemExit(f"{'stdin' if path == '-' else path} is not UTF-8 text (byte {error.start + 1} is 0x{data[error.start]:02x}). Save it as UTF-8, "
                         "in PowerShell with Set-Content -Encoding utf8, and try again. Nothing was done.") from None


def json_source(inline: str | None, file: str | None, what: str) -> Any:
    """JSON given inline, as @FILE or - (stdin), or with --file PATH (- for stdin); exactly one of the two."""
    if bool(inline) == bool(file):
        raise SystemExit(f"{what}: give the JSON inline, as @FILE or -, or with --file PATH (- for stdin), not both")
    source = file if file else "-" if inline == "-" else inline[1:] if inline and inline.startswith("@") else None
    text = read_text(source) if source is not None else inline or ""
    try:
        return json.loads(text)
    except json.JSONDecodeError as error:
        where = "stdin" if source == "-" else source or "the argument"
        raise SystemExit(f"{what} must be JSON ({where}): {error}. {POWERSHELL_HINT}.")


def git_bash_root(env=None, runner=subprocess.run) -> str | None:
    """The folder that Git Bash calls `/`, with forward slashes; None outside of it."""
    env = os.environ if env is None else env
    if not env.get("MSYSTEM"):
        return None
    try:
        said = runner(["cygpath", "-m", "/"], capture_output=True, encoding="utf-8", errors="replace", timeout=5).stdout.strip()
        if re.match(r"[A-Za-z]:", said):
            return said.rstrip("/")
    except (OSError, subprocess.SubprocessError):
        pass
    folder = (env.get("EXEPATH") or "").replace("\\", "/").rstrip("/")
    return re.sub(r"(?:/usr)?/(?:bin|cmd)$", "", folder, flags=re.I) or None


def as_typed(pattern: str | None, root=git_bash_root) -> str | None:
    """A pattern as it was typed (#375). Git Bash takes `/a|b/` for a path and hands over `C:/Program Files/Git/a|b/`."""
    if not pattern or not re.match(r"[A-Za-z]:[\\/].*/[a-z]*$", pattern, re.S):
        return pattern
    folder = root()
    if folder and pattern.replace("\\", "/")[:len(folder) + 1].lower() == f"{folder.lower()}/":
        return pattern[len(folder):]
    return pattern


def pattern_of(args) -> str | None:
    """What `read` looks for: --grep as typed, or --grep-re, which no shell touches."""
    expression = getattr(args, "grep_re", None)
    if expression is None:
        return as_typed(args.grep)
    if args.grep is not None:
        raise SystemExit("read: give --grep or --grep-re, not both")
    return f"/{expression}/i"
