"""Text and JSON a command reads from a file or stdin instead of its arguments.

PowerShell drops the inner double quotes of an argument like '{"page": 2}' when it starts a native program, and reads
@name as splatting, so inline JSON and @FILE both break there. Every command that takes JSON or long text therefore
also takes a file, and `-` for stdin, decoded the same way: UTF-8, UTF-8 with BOM, or UTF-16 with BOM (what
Windows PowerShell 5's > and Out-File write).
"""
from __future__ import annotations

import codecs
import json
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
    if data.startswith(codecs.BOM_UTF16_LE) or data.startswith(codecs.BOM_UTF16_BE):
        return data.decode("utf-16")
    return data.decode("utf-8-sig")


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
