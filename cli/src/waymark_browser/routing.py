"""Compatibility with local installations that already use a rollout.sqlite routing ledger.

No discovery by scanning ports. Only the deployment tool may create or promote a generation.
"""
from __future__ import annotations

import hashlib
import os
import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path

from . import app, identity


def key(name: str) -> str:
    """Same session key as the deployment bootstrap and the 160-character CLI header."""
    return hashlib.sha256(name[:160].encode()).hexdigest()


def database(home: Path) -> sqlite3.Connection:
    """Deployment only. Ordinary clients never create the ledger."""
    db = sqlite3.connect(home / "rollout.sqlite", timeout=15)
    try:
        db.execute("CREATE TABLE IF NOT EXISTS pins (session TEXT PRIMARY KEY, port INTEGER NOT NULL)")
        db.execute("CREATE TABLE IF NOT EXISTS current (id INTEGER PRIMARY KEY, port INTEGER NOT NULL)")
        return db
    except sqlite3.Error:
        db.close()
        raise


def _valid_port(port) -> bool:
    return type(port) is int and 1 <= port <= 65535


def promote(home: Path, port: int, bindings=(), expected: int | None = None) -> None:
    """Publish an already verified generation. Serialize against choose() and preserve all existing claims."""
    if not _valid_port(port) or (expected is not None and not _valid_port(expected)):
        raise ValueError("Invalid Waymark deployment port")
    with closing(database(home)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        current = db.execute("SELECT port FROM current WHERE id=1").fetchone()
        if current == (port,) and expected is not None and expected != port:
            # Retrying an acknowledged-or-lost promotion must not re-import stale session data.
            return
        if expected is not None and current != (expected,):
            raise RuntimeError("Default changed during staging")
        for session, pinned in bindings:
            if (not isinstance(session, str) or len(session) != 64
                    or any(c not in "0123456789abcdef" for c in session) or not _valid_port(pinned)):
                raise ValueError("Invalid Waymark session binding")
            db.execute("INSERT INTO pins VALUES (?,?) ON CONFLICT(session) DO NOTHING", (session, pinned))
        db.execute("INSERT OR REPLACE INTO current VALUES (1,?)", (port,))


@contextmanager
def _transaction(ledger: Path, claim: bool):
    mode = "rw" if claim else "ro"
    try:
        with closing(sqlite3.connect(f"{ledger.absolute().as_uri()}?mode={mode}", uri=True, timeout=5)) as db, db:
            db.execute("BEGIN IMMEDIATE" if claim else "BEGIN")
            yield db
    except sqlite3.Error as error:
        raise SystemExit("Cannot read Waymark route. Check the deployment or specify --url.") from error


def _port(row) -> int:
    if not row or not _valid_port(row[0]):
        raise SystemExit("Invalid Waymark rollout port. Check the deployment or specify --url.")
    return row[0]


def _pinned(db, pin):
    return db.execute("SELECT port FROM pins WHERE session=?", (pin,)).fetchone() if pin else None


def choose(ledger: Path, session: str | None, claim: bool) -> int:
    pin = key(session) if session else None
    with _transaction(ledger, claim) as db:
        row = _pinned(db, pin)
        if row:
            return _port(row)
        port = _port(db.execute("SELECT port FROM current WHERE id=1").fetchone())
        if pin and claim:
            db.execute("INSERT INTO pins(session,port) VALUES (?,?)", (pin, port))
        return port


def snapshot(ledger: Path, session: str | None = None) -> dict:
    """Consistent read-only view of admission and existing pins. No probe or session disclosure."""
    with _transaction(ledger, False) as db:
        current = _port(db.execute("SELECT port FROM current WHERE id=1").fetchone())
        row = _pinned(db, key(session) if session else None)
        counts = {str(_port(r)): r[1] for r in db.execute("SELECT port, COUNT(*) FROM pins GROUP BY port")}
        return {"currentPort": current, "sessionPort": _port(row) if row else current,
                "sessionPinned": bool(row), "pinCounts": counts}


def _session(args) -> str:
    who = identity.detect(args.agent, args.session, args.window)
    return who.cli_headers()["X-Waymark-Session"]


def status(args) -> dict:
    """Report routing without creating, migrating or contacting any instance."""
    if args.url or os.getenv("WAYMARK_URL"):
        return {"managed": False, "reason": "explicit-url"}
    if os.getenv("WAYMARK_HOME"):
        return {"managed": False, "reason": "custom-home"}
    ledger = Path.home() / ".waymark" / "rollout.sqlite"
    if not ledger.is_file():
        return {"managed": False, "reason": "no-ledger"}
    return {"managed": True, **snapshot(ledger, _session(args))}


def apply(args) -> None:
    if args.command == "setup" or os.getenv("WAYMARK_HOME"):
        return
    # App stop uses app.json, not --url. Never let an explicit URL bypass the multi-instance guard.
    stopping = args.command == "stop" and not args.id
    if not stopping and (args.url or getattr(args, "port", None) or os.getenv("WAYMARK_URL")):
        return
    ledger = Path.home() / ".waymark" / "rollout.sqlite"
    if not ledger.is_file():
        return
    if stopping:
        raise SystemExit("Multiple instances may be running. Close the intended desktop window explicitly.")
    # Anonymous stdio bridges bind once for their lifetime; a named bridge must keep
    # using the same listener as the CLI and SDK even if the bridge is restarted.
    anonymous_bridge = args.command == "mcp" and not (args.session or os.getenv("WAYMARK_SESSION"))
    admin = args.command in {"doctor", "start", "demo"} or anonymous_bridge
    session = None if admin else _session(args)
    port = choose(ledger, session, not admin and args.command not in {"status", "tasks", "agents", "stats"})
    args.url = f"http://127.0.0.1:{port}"
    if args.command == "mcp" and not anonymous_bridge:
        # A down pinned listener is not permission to start the latest build with old task references.
        args.autostart = False
    if args.command == "start":
        args.port = port
    if args.command in {"doctor", "start"} and not args.app_dir and not os.getenv("WAYMARK_APP_DIR"):
        args.app_dir = app.remembered_app_dir()
