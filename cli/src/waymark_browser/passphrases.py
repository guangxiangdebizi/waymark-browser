"""Passphrases a person types or a script pipes in: for a portable backup (#116) and for sync (#123)."""
from __future__ import annotations

import getpass
import locale
import sys
from typing import Any, Callable

from .client import WaymarkError


def ask(what: str, again: bool = False, unequal: str = "The two differ. Nothing was changed.") -> str:
    """Asked for, never taken from the command line; a script may pipe the answers in, one on a line."""
    if not sys.stdin.isatty():
        # UTF-8 like every other input (cli_input.py). Read in the code page of this computer, the same bytes would be other
        # letters on the next one.
        pipe = getattr(sys.stdin, "buffer", None)
        try:
            return (pipe.readline().decode("utf-8-sig") if pipe else sys.stdin.readline()).rstrip("\r\n")
        except UnicodeDecodeError:
            raise SystemExit("What was piped in is not UTF-8 text. Pipe it in as UTF-8, or run the command in a terminal and type it. Nothing was done.") from None
    first = getpass.getpass(f"{what}: ")
    if again and getpass.getpass("Again: ") != first:
        raise SystemExit(unequal)
    return first


SHORTEST = 12  # MIN_PASSPHRASE in src/browser/backup/backupCrypto.ts


def misheard(secret: str) -> list[str]:
    """What releases up to 0.41 made of words beyond ASCII on a computer with a code page of its own: typed, they reached a
    stopped Waymark in that code page; piped in, they were read in it. There are backups and folders locked with the result."""
    if len(secret) < SHORTEST:
        return []  # refused as too short; garbled it is longer, and would lock something new
    page, heard = locale.getpreferredencoding(False), []
    for way in (lambda: secret.encode(page).decode("utf-8", "replace"), lambda: secret.encode("utf-8").decode(page)):
        try:
            heard.append(way())
        except UnicodeError:
            pass  # that ended in an error, and locked nothing
    return [words for words in heard if words != secret]


def unlock(secret: str | None, attempt: Callable[[str | None], Any], refused: str) -> Any:
    """What `attempt` answers with the passphrase, or with what an earlier release made of it. `refused` is the reason of an
    answer that says it does not fit; when none does, the answer to what was given counts."""
    first: Any = None
    for words in [secret, *(misheard(secret) if secret else [])]:
        try:
            answer = attempt(words)
            reason = answer.get("reason") if isinstance(answer, dict) else None
        except WaymarkError as error:
            answer, reason = error, (error.data or {}).get("reason")
        if reason != refused:
            break
        first = first or answer
    else:
        answer = first
    if isinstance(answer, WaymarkError):
        raise answer
    return answer
