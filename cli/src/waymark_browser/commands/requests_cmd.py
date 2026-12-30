"""`waymark requests`: what sites received from the browser and answered (docs/network-record.md)."""
from __future__ import annotations

import argparse
from typing import Any, Callable

ACTIONS = {"list": "requests", "show": "request", "site": "site", "keep": "keep", "export": "har"}


def add_requests_parser(sub: Any, page_arg: Callable[[str], Any]) -> None:
    p = sub.add_parser("requests", help="what sites received from the browser and answered: list, show, site, keep, export", epilog=(
        "examples:\n"
        "  waymark requests                                  # the newest requests of all tabs\n"
        "  waymark requests --page 3 --refused               # what tab 3 was refused, with status and size\n"
        "  waymark requests show n20261224-101530-4242-1-17  # headers, what was sent, what a refused request said\n"
        "  waymark requests site example.com                 # who got which data, and which values of this device\n"
        "  waymark requests keep *.example.com --profile anon --days 30   # keep the JSON its pages load\n"
        "  waymark requests show ID --path data.items.0      # one field of a kept answer, without another visit\n"
        "  waymark requests export --visit ID                # a HAR 1.2 file"))
    p.add_argument("operation", nargs="?", default="list", choices=list(ACTIONS))
    p.add_argument("target", nargs="?", help="show: the id of a request; site: a host; keep: hosts, separated by commas")
    p.add_argument("--page", type=page_arg, help="only this tab")
    p.add_argument("--profile", help="only this browser profile")
    p.add_argument("--address", help="list: part of the address; export: the site")
    p.add_argument("--visit", help="only this visit")
    p.add_argument("--compare", help="site: another visit to hold --visit against")
    p.add_argument("--action", dest="ledger_id", metavar="ID", help="list: what this action of the ledger set off")
    p.add_argument("--refused", action="store_true", help="list: only answers of 400 and more, and failures")
    p.add_argument("--path", help="show: a field of a JSON answer, such as data.items.0.title or data.items.*.id")
    p.add_argument("--offset", type=int, help="show: continue a long text here")
    p.add_argument("--limit", type=int)
    p.add_argument("--types", help="keep: kinds of content, separated by commas (default json)")
    p.add_argument("--days", type=float, help="keep: for how long (default 1; 0 ends it)")
    p.add_argument("--reads", choices=["on", "off"], help="keep: also record what scripts read from the browser; anonymous profiles only")


def request_body(args: argparse.Namespace) -> dict[str, Any]:
    op, target = args.operation, args.target
    if op == "show" and not target:
        raise SystemExit("requests show needs the id of a request, from `waymark requests`")
    body: dict[str, Any] = {"action": ACTIONS[op], "page": args.page, "profile": args.profile, "url": args.address, "visit": args.visit, "compare": args.compare,
                            "path": args.path, "offset": args.offset, "limit": args.limit, "days": args.days}
    if op == "show":
        body["id"] = target
    elif target:
        body["url"] = target
    if op == "list" and args.ledger_id:
        body["id"] = args.ledger_id
    if args.refused:
        body["refused"] = True
    if args.types:
        body["types"] = [kind.strip() for kind in args.types.split(",") if kind.strip()]
    if args.reads:
        body["reads"] = args.reads == "on"
    return {key: value for key, value in body.items() if value is not None}


def hidden_line(found: dict[str, Any]) -> list[str]:
    """What an agent may not read where AIs keep to their own tabs. A person is shown everything."""
    hidden = found.get("hidden")
    return [f"{hidden['requests']} more are not shown. {hidden['why']}"] if hidden else []


def show_requests(found: dict[str, Any]) -> str:
    lines = [f"{found['total']} requests, {found['refused']} refused" + (f", {found['answersNotKept']} answers not kept" if found.get("answersNotKept") else "")]
    lines += hidden_line(found)
    if found.get("note"):
        lines.append(found["note"])
    for row in found["requests"]:
        size = f" sent {row['sent']} B" if row.get("sent") else ""
        extra = "".join([f" kept {row['kept']} B" if row.get("kept") else "", f" not kept: {row['notKept']}" if row.get("notKept") else "", " leaving" if row.get("leaving") else ""])
        lines.append(f"{row['at'][11:23]} {str(row.get('status') or row.get('error') or '…'):>4} {row['type']:<10} {row['method']:<4} {row['url'][:110]}{size}{extra}\n    {row['id']}")
    return "\n".join(lines)


def run_requests_cmd(client: Any, args: argparse.Namespace, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    result = client.api("requests", request_body(args))
    if args.operation == "list" and not as_json:
        emit(show_requests(result), False)
    elif args.operation == "export" and not as_json:
        emit("\n".join([f"{result['requests']} requests written to {result['file']}", *hidden_line(result)]), False)
    else:
        emit(result, True)
