"""`waymark claims`: what tasks that share an account hold, so that they do not overwrite each other (#187)."""
from __future__ import annotations

from typing import Any, Callable
from urllib.parse import quote


def add_claims_parser(sub: Any) -> None:
    p = sub.add_parser("claims", help="see what tasks hold of an account they share; claim a draft or basket; take one over")
    p.add_argument("action", nargs="?", default="list", choices=["list", "add", "release", "take", "free"],
                   help="add and release are for the task you are in; take and free are for you as the person")
    p.add_argument("name", nargs="?", help="add, release: the object, e.g. 'draft 123'; take, free: the id from the list")
    p.add_argument("--page", type=int, help="with add: the tab whose site and address the object belongs to")
    p.add_argument("--covers", action="append", metavar="PATH", help="with add: a path of the site it is about, * for anything; repeat for more")


def show_claims(claims: list[dict]) -> str:
    if not claims:
        return "No task holds anything."
    lines = []
    for item in claims:
        who = item["task"]["name"] if item.get("task") else "you"
        what = "input that is not saved" if item.get("kind") == "form" else ", ".join(item["covers"])
        lines.append(f"{item['id']}  {item['object']}  on {item['site']}  ({what})\n    held by {who} until {item['until'][11:16]} UTC" + (", longer while it works" if item.get("task") else ""))
    return "\n".join(lines)


def run_claims_cmd(client: Any, args: Any, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    if args.action in ("add", "take", "free") and not args.name:
        raise SystemExit(f"claims {args.action} needs {'the name of the object' if args.action == 'add' else 'an id from `waymark claims`'}")
    if args.action == "list":
        claims = client.api("claims")["claims"]
        emit({"claims": claims} if as_json else show_claims(claims), as_json)
    elif args.action in ("take", "free"):
        result = client.api(f"claims/{quote(args.name, safe='')}/{args.action}", {})
        emit(result if as_json else ("It is yours now; tasks keep off it." if args.action == "take" else "Nobody holds it any more."), as_json)
    else:
        call: dict[str, Any] = {"action": "claim" if args.action == "add" else "release"}
        call.update({key: value for key, value in (("object", args.name), ("page", args.page), ("covers", args.covers)) if value is not None})
        result = client.call("tabs", call)
        emit(result if as_json else (f"Claimed {result['object']} ({', '.join(result['covers'])}) until {result['until'][11:16]} UTC, longer while you work"
                                     if args.action == "add" else f"Released: {', '.join(result['released']) or 'nothing was claimed'}"), as_json)
