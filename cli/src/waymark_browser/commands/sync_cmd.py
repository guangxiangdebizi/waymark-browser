"""`waymark sync`: a profile that goes on where you left it on your other computer (#123, docs/sync.md)."""
from __future__ import annotations

import getpass
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

ACTIONS = ("status", "enable", "disable", "push", "pull", "resolve")
FOR_PEOPLE = ("enable", "disable", "resolve")


def add_sync_parser(sub: Any) -> None:
    p = sub.add_parser("sync", help="keep a profile in sync with your other computers, through a folder, WebDAV or S3 of your own")
    p.add_argument("action", nargs="?", default="status", choices=ACTIONS,
                   help="status (default); enable / disable a profile; push / pull now; resolve what waits for your choice")
    p.add_argument("profile", nargs="?", help="the profile; with enable left out: list the profiles that storage holds")
    p.add_argument("--folder", help="enable: a folder your computers share (OneDrive, Syncthing, a network drive)")
    p.add_argument("--webdav", metavar="URL", help="enable: a WebDAV share, such as Nextcloud; you are asked for its password")
    p.add_argument("--user", help="enable: the user name for --webdav")
    p.add_argument("--s3", metavar="BUCKET", help="enable: an S3 bucket; you are asked for its secret key")
    p.add_argument("--endpoint", metavar="URL", help="enable: the address of an S3 store other than Amazon's")
    p.add_argument("--region", help="enable: the region of the bucket (default us-east-1)")
    p.add_argument("--prefix", help="enable: a folder inside the bucket")
    p.add_argument("--access-key", metavar="ID", help="enable: the access key id for --s3")
    p.add_argument("--keep", metavar="VERSION", help="resolve: go on with this version: here, there, or the id from status")
    p.add_argument("--open-anyway", action="store_true", help="resolve: open it here although another computer has it or cannot be asked")
    p.add_argument("--agree", action="store_true", help="resolve: use it on this computer as well, for the reason status gives")


def ask(what: str, again: bool = False) -> str:
    """Asked for, never taken from the command line; a script may pipe the answers in, one on a line."""
    if not sys.stdin.isatty():
        return sys.stdin.readline().rstrip("\r\n")
    first = getpass.getpass(f"{what}: ")
    if again and getpass.getpass("Again: ") != first:
        raise SystemExit("The two differ. Nothing was changed.")
    return first


def storage_of(args: Any) -> dict[str, Any] | None:
    """What the arguments say about the storage, with its password asked for; None when they name none."""
    given = [name for name in ("folder", "webdav", "s3") if getattr(args, name)]
    if len(given) > 1:
        raise SystemExit("Name one storage: --folder, --webdav or --s3.")
    if not given:
        return None
    if args.folder:
        return {"storage": "folder", "settings": {"folder": str(Path(args.folder).expanduser().resolve())}}
    if args.webdav:
        secrets = {"password": ask("Password of the WebDAV share")} if args.user else {}
        return {"storage": "webdav", "settings": {"url": args.webdav, **({"user": args.user} if args.user else {})}, "secrets": secrets}
    if not args.access_key:
        raise SystemExit("--s3 needs --access-key ID; the secret key is asked for.")
    settings = {"bucket": args.s3, "accessKeyId": args.access_key, "url": args.endpoint, "region": args.region, "prefix": args.prefix}
    return {"storage": "s3", "settings": {name: value for name, value in settings.items() if value}, "secrets": {"secretAccessKey": ask("Secret key of the bucket")}}


def when(iso: str | None) -> str:
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M") if iso else ""


def size(count: int) -> str:
    return f"{count / 1048576:.1f} MB" if count >= 1048576 else f"{count / 1024:.0f} KB" if count >= 1024 else f"{count} B"


def show_status(answer: dict) -> str:
    profiles = answer["profiles"]
    if not profiles:
        return "No profile is kept in sync. Turn it on with: waymark sync enable PROFILE --folder FOLDER"
    lines = []
    for item in profiles:
        lines.append(f"{'! ' if item.get('needsPerson') else '  '}{item['profile']:<16} {item['text']}")
        if item["state"] in ("conflict", "review"):
            for version in item.get("versions", [])[:6]:
                marks = [word for word, on in (("newest", version.get("newest")), ("this computer's", version.get("here")), ("put away", version.get("aside"))) if on]
                lines.append(f"      {version['id'][:8]}  {when(version['at'])}  {version['computer']}  {size(version['bytes'])}{'  (' + ', '.join(marks) + ')' if marks else ''}")
            here, there = ("this computer's copy", "the last version that was sent") if item["state"] == "review" else ("this computer's", "the other computer's")
            lines.append(f"      waymark sync resolve {item['profile']} --keep here   ({here}), or --keep there ({there}), or --keep ID")
        elif item["state"] == "ask":
            lines.append(f"      waymark sync resolve {item['profile']} --agree")
        elif item["state"] in ("in-use", "review-there", "offline"):
            lines.append(f"      to open it here anyway: waymark sync resolve {item['profile']} --open-anyway")
    lines.append("Kept in: " + "; ".join(place["where"] for place in answer["places"]))
    return "\n".join(lines)


def show_offered(profiles: list[dict]) -> str:
    if not profiles:
        return "That storage holds no profile yet. Turn sync on with: waymark sync enable PROFILE and the same storage"
    rows = [f"  {item['profile']:<16} {when(item['at'])}  {item['computer']}{'  (in sync here)' if item['synced'] else ''}" for item in profiles]
    return "\n".join(["Profiles there:", *rows, "Bring one to this computer with: waymark sync enable PROFILE and the same storage"])


def enable(client: Any, args: Any, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    request = storage_of(args)
    if request is None:
        places = client.api("sync")["places"]
        if len(places) != 1:
            raise SystemExit("Say where to keep it: --folder FOLDER, --webdav URL or --s3 BUCKET." + (" You already use: " + "; ".join(place["where"] for place in places) if places else ""))
        request = {"place": places[0]["id"]}
    else:
        request["passphrase"] = ask("Passphrase for your synced profiles (12 characters or more, the same on every computer)", again=bool(args.profile))
    if not args.profile:
        offered = client.api("sync/offered", request)
        emit(offered if as_json else show_offered(offered["profiles"]), as_json)
        return
    result = client.api(f"sync/{quote(args.profile, safe='')}/enable", request)
    emit(result if as_json else f"{args.profile} is kept in sync in {result['where']}: {result['text']}.", as_json)


def run_sync_cmd(client: Any, args: Any, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    if args.action == "status":
        answer = client.api("sync?refresh=1" + (f"&profile={quote(args.profile, safe='')}" if args.profile else ""))
        if args.profile:
            answer["profiles"] = [item for item in answer["profiles"] if item["profile"] == args.profile]
        emit(answer if as_json else show_status(answer), as_json)
        return
    if not args.profile and args.action != "enable":
        raise SystemExit(f"waymark sync {args.action} needs a profile.")
    if args.action in FOR_PEOPLE:
        # Decisions and passphrases are a person's. An agent's shell carries its marker, and the server refuses it too.
        if client.headers.get("X-Waymark-Agent") and client.headers.get("X-Waymark-Agent-Source") != "tty":
            raise SystemExit(f"waymark sync {args.action} is for a person, and this shell belongs to an agent. Use the console, or a terminal of your own.")
        client.headers["X-Waymark-Local-Settings"] = "cli"
    if args.action == "enable":
        enable(client, args, as_json, emit)
        return
    # A large profile over a slow line takes its time.
    client.timeout = 3600
    body: dict[str, Any] = {}
    if args.action == "resolve":
        body = {**({"keep": args.keep} if args.keep else {}), **({"openAnyway": True} if args.open_anyway else {}), **({"agree": True} if args.agree else {})}
        if not body:
            raise SystemExit("Say what to do: --keep here|there|ID, --open-anyway or --agree. `waymark sync status` shows what waits.")
    result = client.api(f"sync/{quote(args.profile, safe='')}/{args.action}", body)
    if as_json:
        emit(result, True)
        return
    if args.action == "disable":
        note = "" if result["told"] else " The storage could not be told: other computers may see it as in use here."
        emit(f"{args.profile} is no longer kept in sync on this computer. What is here stays; the versions in the storage stay for your other computers.{note}", False)
        return
    sent = f" Sent {size(result['sent']['bytes'])}." if result.get("sent") else ""
    taken = {True: " The newer version is here now.", False: " Nothing newer was there."}.get(result.get("taken"), "")
    emit(f"{args.profile}: {result['text']}.{sent}{taken}", False)
