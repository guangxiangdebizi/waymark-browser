"""`waymark backup` and `waymark restore` (#116): what people would miss, without caches, and back."""
from __future__ import annotations

import getpass
import json
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable

from .. import app


def add_backup_parsers(sub: Any) -> None:
    p = sub.add_parser("backup", help="save profiles, sign-ins, settings, schedules and skills (no caches) to one file")
    p.add_argument("file", nargs="?", help="where to write it (default: waymark-backup-<time>.zip here)")
    p.add_argument("--portable", action="store_true", help="for another computer: seal its secrets with a passphrase you are asked for")
    p.add_argument("--app-dir", help="Waymark's folder, when it is stopped and not where setup put it")
    p = sub.add_parser("restore", help="put a backup back; Waymark must be stopped (a dry run need not)")
    p.add_argument("file", help="the backup")
    p.add_argument("--dry-run", action="store_true", help="only say what it would restore")
    p.add_argument("--app-dir", help="Waymark's folder, when it is stopped and not where setup put it")


def passphrase(confirm: bool) -> str:
    """Asked for, never taken from the command line; a script may pipe it in on standard input."""
    if not sys.stdin.isatty():
        return sys.stdin.readline().rstrip("\r\n")
    first = getpass.getpass("Passphrase (12 characters or more): ")
    if confirm and getpass.getpass("Again: ") != first:
        raise SystemExit("The two passphrases differ. Nothing was written.")
    return first


def stopped_instance(args: Any, action: str, target: str, flags: list[str], secret: str | None) -> dict:
    directory = app.find_app_dir(getattr(args, "app_dir", None))
    node = app.tool("node")
    if not directory or not node:
        raise SystemExit("Waymark's folder or Node.js was not found; pass --app-dir, or start Waymark and try again.")
    command = [node, str(Path("dist") / "browser" / "backup" / "cli.js"), action, target, *flags, *(["--passphrase"] if secret is not None else [])]
    result = subprocess.run(command, cwd=directory, input=(secret or "") + "\n", capture_output=True, text=True, timeout=3600)
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise SystemExit(f"waymark {action} failed: {(result.stderr or result.stdout).strip()[-400:]}") from None


def run_backup_cmd(client: Any, args: Any, emit: Callable[[Any, bool], None]) -> int:
    running = client.health()
    if args.command == "backup":
        target = str(Path(args.file or f"waymark-backup-{time.strftime('%Y%m%dT%H%M%S')}.zip").resolve())
        secret = passphrase(True) if args.portable else None
        if running:
            answer = client.api("backup", {"file": target, **({"passphrase": secret} if secret is not None else {})})
        else:
            answer = stopped_instance(args, "backup", target, ["--portable"] if args.portable else [], secret)
    else:
        target = str(Path(args.file).resolve())
        if not os.path.isfile(target):
            raise SystemExit(f"{target} does not exist.")
        if running and not args.dry_run:
            raise SystemExit("Waymark is running and holds these files. Stop it (waymark stop), then restore. --dry-run works while it runs.")
        secret = passphrase(False) if _portable(target) else None
        if running:
            answer = client.api("backup/restore", {"file": target, "dryRun": True, **({"passphrase": secret} if secret is not None else {})})
        else:
            answer = stopped_instance(args, "restore", target, ["--dry-run"] if args.dry_run else [], secret)
    emit(answer, True)
    return 1 if isinstance(answer, dict) and answer.get("error") else 0


def _portable(file: str) -> bool:
    """Whether the backup asks for a passphrase: its manifest says so."""
    import zipfile
    try:
        with zipfile.ZipFile(file) as archive:
            return json.loads(archive.read("waymark-backup.manifest")).get("mode") == "portable"
    except (OSError, KeyError, ValueError, zipfile.BadZipFile):
        return False
