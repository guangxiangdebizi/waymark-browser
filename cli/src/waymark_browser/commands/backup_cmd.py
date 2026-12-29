"""`waymark backup` and `waymark restore` (#116): what people would miss, without caches, and back."""
from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from .. import app, instances, service
from ..client import is_loopback
from ..passphrases import ask, unlock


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
    return ask("Passphrase (12 characters or more)", confirm, "The two passphrases differ. Nothing was written.")


def place_of(args: Any, url: str) -> tuple[Path | None, dict[str, str]]:
    """Where the stopped Waymark of this address runs, and the environment in which its data is found. Several share a
    computer, and a restore into another one's folder would replace what that one has."""
    if not is_loopback(url):
        raise SystemExit(f"Waymark at {url} cannot be reached. One that is stopped is backed up and restored on its own computer.")
    env, port, explicit = dict(os.environ), urlsplit(url).port or 80, getattr(args, "app_dir", None)
    if env.get("WAYMARK_CONFIG"):
        return app.find_app_dir(explicit), env
    own = service.own_configuration(port)
    if own:
        release = own[0] if own[0] and (own[0] / "dist" / "browser" / "backup" / "cli.js").is_file() else None
        return app.find_app_dir(explicit or (str(release) if release else None)), {**env, "WAYMARK_CONFIG": str(own[1])}
    # What `waymark setup` and `waymark start` made has its data in the folder of the app.
    ours = {instances.DEFAULT_PORT, *instances.of_the_app(app.home())}
    if not explicit and port not in ours:
        raise SystemExit(f"No Waymark that runs at port {port} is known here. Name its folder with --app-dir, or its configuration in WAYMARK_CONFIG.")
    return app.find_app_dir(explicit), env


def stopped_instance(args: Any, url: str, action: str, target: str, flags: list[str], secret: str | None) -> dict:
    directory, env = place_of(args, url)
    node = app.tool("node")
    if not directory or not node:
        raise SystemExit("Waymark's folder or Node.js was not found; pass --app-dir, or start Waymark and try again.")
    command = [node, str(Path("dist") / "browser" / "backup" / "cli.js"), action, target, *flags, *(["--passphrase"] if secret is not None else [])]
    # Node.js reads and writes UTF-8; in the code page of the computer the passphrase would be another one.
    result = subprocess.run(command, cwd=directory, env=env, input=(secret or "") + "\n", capture_output=True, encoding="utf-8", errors="replace")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError:
        raise SystemExit(f"waymark {action} failed: {(result.stderr or result.stdout).strip()[-400:]}") from None


def run_backup_cmd(client: Any, args: Any, emit: Callable[[Any, bool], None]) -> int:
    running = client.health()
    client.timeout = 24 * 3600  # some GB take minutes, and the answer comes when the file is whole
    if args.command == "backup":
        target = str(Path(args.file or f"waymark-backup-{time.strftime('%Y%m%dT%H%M%S')}.zip").resolve())
        secret = passphrase(True) if args.portable else None
        if running:
            answer = client.api("backup", {"file": target, **({"passphrase": secret} if secret is not None else {})})
        else:
            answer = stopped_instance(args, client.url, "backup", target, ["--portable"] if args.portable else [], secret)
    else:
        target = str(Path(args.file).resolve())
        if not os.path.isfile(target):
            raise SystemExit(f"{target} does not exist.")
        if running and not args.dry_run:
            raise SystemExit("Waymark is running and holds these files. Stop it (waymark stop), then restore. --dry-run works while it runs.")
        answer = unlock(passphrase(False) if _portable(target) else None, lambda secret: (
            client.api("backup/restore", {"file": target, "dryRun": True, **({"passphrase": secret} if secret is not None else {})}) if running
            else stopped_instance(args, client.url, "restore", target, ["--dry-run"] if args.dry_run else [], secret)), "restore-refused")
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
