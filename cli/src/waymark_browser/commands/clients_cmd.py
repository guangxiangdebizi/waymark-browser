"""`waymark clients`: where the MCP clients of this computer look for Waymark; `repair` gives them another port (#49)."""
from __future__ import annotations

import argparse

from .. import app, instances, registrations
from ..client import WaymarkError, base_url


def add_clients_parser(sub) -> None:
    parser = sub.add_parser("clients", help="which MCP clients of this computer are registered, and whether a Waymark answers there",
                            description="Without an action: every registration found in the files of Claude Code, Codex, Cursor, VS Code, WorkBuddy and "
                                        "Claude Desktop, those of the project folders known here included. Reads only Waymark's own entries and changes nothing.")
    actions = parser.add_subparsers(dest="operation")
    repair = actions.add_parser("repair", help="register clients whose address reaches no Waymark at one that runs",
                                description="Changes the port in Waymark's entries and nothing else in these files. A copy of each file is kept beside it.",
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    repair.add_argument("--to", type=port_of, metavar="PORT", help="the Waymark to register them at (default: the CLI's own, or the only one that runs)")
    repair.add_argument("--from", dest="source", type=port_of, metavar="PORT", help="those registered at this port, also when a Waymark answers there (default: every address where none answers)")
    repair.add_argument("--client", action="append", metavar="NAME", help="only this client, e.g. codex (repeatable)")
    repair.add_argument("--dry-run", action="store_true", help="only say what would change")


def port_of(value: str) -> int:
    port = int(value) if value.isdigit() else registrations.local_port(value)
    if not port or port > 65535:
        raise argparse.ArgumentTypeError(f"{value!r} is not a port of this computer")
    return port


def _rows(found: registrations.Found, answers: dict[int, dict]) -> list[dict]:
    return [{"client": item.client, "name": item.name, "scope": item.scope, **({"folder": item.folder} if item.folder else {}), "file": str(item.file),
             "address": item.endpoint, "waymark": (answers.get(item.port) or {}).get("version")} for item in found.registrations]


def _target(wanted: int | None, url: str | None, answers: dict[int, dict]) -> int:
    own = registrations.local_port(base_url(url))
    port = wanted or (own if own in answers else next(iter(answers)) if len(answers) == 1 else None)
    if not answers:
        raise WaymarkError("No Waymark runs on this computer. Start it, then repair the registrations; nothing was changed.", code="USAGE")
    if port not in answers:
        running = ", ".join(f"{number} (v{info.get('version', '?')})" for number, info in answers.items())
        raise WaymarkError((f"No Waymark answers at {port}" if port else "More than one Waymark runs here") + f". Name one of these with --to: {running}. Nothing was changed.", code="USAGE")
    return port


def _repair(args, found: registrations.Found, answers: dict[int, dict]) -> tuple[dict, int]:
    target = _target(args.to, args.url, answers)
    chosen = [item for item in found.registrations if item.port != target and (not args.client or item.client in args.client)
              and (item.port == args.source if args.source else item.port not in answers and not item.starts)]
    rows = registrations.move(chosen, target, dry_run=args.dry_run)
    token = answers[target].get("access") == "token" and any(item.path[-1] == "url" for item in chosen)
    return {"to": target, "files": rows, **({"token": True} if token else {})}, int(any("error" in row for row in rows))


def _say(result: dict, dry_run: bool) -> list[str]:
    if not result["files"]:
        return ["Every registration reaches a Waymark. To move some all the same, name their port with --from."]
    lines = []
    for row in result["files"]:
        what = f"{', '.join(row['clients'])}: {', '.join(map(str, row['from']))} -> {row['to']} in {row['file']}"
        lines.append(f"not changed: {what}: {row['error']}" if "error" in row else f"would change: {what}" if dry_run else f"changed: {what} (the file before: {row['backup']})")
    if result.get("token"):
        lines.append(f"The Waymark at {result['to']} asks for a token, which an address does not carry: see docs/access.md, or connect these clients in its console.")
    if any(row["changed"] for row in result["files"]):
        lines.append("Restart these clients, or reconnect waymark in them (/mcp in Claude Code).")
    return lines


def run(args) -> tuple[dict | list, list[str], int]:
    """(what --json prints, the lines for a person, exit code)."""
    found = registrations.find(waymark_home=app.home())
    known = {*instances.recorded(app.home()), instances.DEFAULT_PORT, *(item.port for item in found.registrations)}
    wanted = {getattr(args, "to", None), getattr(args, "source", None), registrations.local_port(base_url(args.url))}
    answers = instances.answering(known | {port for port in wanted if port})
    if args.operation == "repair":
        result, code = _repair(args, found, answers)
        return result, _say(result, args.dry_run), code
    rows = _rows(found, answers)
    lines = [f"{'ok ' if row['waymark'] else '!! '} {row['client']} ({row['name']})  {row['address']}  {'v' + row['waymark'] if row['waymark'] else 'no Waymark answers'}  {row['file']}"
             + (f"  for {row['folder']}" if row["scope"] == "local" else "") for row in rows]
    lines += [f"!!  {client}  {path} is not valid, so it was not read" for client, path in found.unreadable]
    dead = [item for item in found.registrations if item.port not in answers and not item.starts]
    if dead and answers:
        own = registrations.local_port(base_url(args.url))
        lines.append(f"To repair: {registrations.command(own if own in answers else next(iter(answers)) if len(answers) == 1 else None)}")
    return {"registrations": rows, "running": {str(port): info.get("version") for port, info in answers.items()}}, lines or ["No MCP client of this computer is registered with a Waymark address."], int(bool(dead))
