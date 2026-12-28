"""The token of a Waymark that requires one (#112): where it comes from, and proof that the program on the port may have it.

A Waymark in token mode keeps its master token in a file only its owner can read (src/core/auth/masterToken.ts). The
command line, the SDK and the stdio bridge read it there, so they go on working when the mode is switched on.
$WAYMARK_TOKEN names another token, for a program that should not have every right.

Before a token is sent, GET /health?challenge=... must answer with an HMAC over the challenge and the address, made
with the token's hash: another program that took the port cannot compute it, and never sees the token.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import stat
from pathlib import Path
from typing import Callable
from urllib.parse import urlsplit

TOKEN = re.compile(r"wmk_([a-z0-9]{8,16})_[A-Za-z0-9_-]{43}")


def master_token(url: str) -> str | None:
    """The master token of the local Waymark at this address, or None. Only for loopback addresses: the caller checks that."""
    parts = urlsplit(url)
    home = Path(os.environ.get("WAYMARK_HOME") or Path.home() / ".waymark")
    path = home / "access" / f"{parts.port or 80}.token"
    try:
        if os.name != "nt" and stat.S_IMODE(path.stat().st_mode) & 0o077:
            return None  # readable by others: the app replaces such a file and accepts the new token only
        token = path.read_text("utf-8").strip()
    except (OSError, UnicodeDecodeError):
        return None
    return token if TOKEN.fullmatch(token) else None


def proof(token: str, address: str, challenge: str) -> str:
    key = hashlib.sha256(token.encode()).digest()
    return hmac.new(key, f"waymark-health-v1\n{address}\n{challenge}".encode(), hashlib.sha256).hexdigest()


def is_issuer(token: str, url: str, get: Callable[[str], str]) -> bool:
    """Whether the Waymark at url made this token. get(path) returns the body of a GET sent without the token."""
    match = TOKEN.fullmatch(token)
    if not match:
        return False
    challenge = secrets.token_urlsafe(24)
    try:
        answer = json.loads(get(f"/health?challenge={challenge}&token={match.group(1)}"))
    except ValueError:
        return False
    given = answer.get("proof") if isinstance(answer, dict) else None
    return isinstance(given, str) and hmac.compare_digest(given, proof(token, urlsplit(url).netloc, challenge))
