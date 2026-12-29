"""CLI cookies subcommand handler (sources, export, import including --from-browser)."""
from __future__ import annotations

import argparse
import json
from typing import Any, Callable

from ..cli_input import json_source
from ..whole_file import write_output


def _format_sources(sources: list[dict]) -> str:
    if not sources:
        return "No local browsers with reusable cookies were found."
    lines = []
    for s in sources:
        tags = [s["channel"], s["encryption"]]
        if s.get("locked"):
            tags.append("locked")
        if s.get("liveEndpoint"):
            tags.append("live " + s["liveEndpoint"])
        lines.append(f"{s['browser']} [{s['profile']}] - {', '.join(tags)}")
    return "\n".join(lines)


def run_cookies_cmd(client: Any, args: argparse.Namespace, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    """List local browser cookie sources, export cookies, or import cookies into a profile (#8)."""
    payload: dict[str, Any] = {"action": args.action}
    if args.domain:
        payload["domains"] = args.domain
    if args.profile:
        payload["profile"] = args.profile
    if args.action == "sources":
        result = client.call("cookies", payload)
        emit(result if as_json else _format_sources(result.get("sources", [])), as_json)
        return
    if args.action == "export":
        result = client.call("cookies", payload)
        if args.file:
            write_output(args.file, [json.dumps(result["cookies"], ensure_ascii=False, indent=2).encode("utf-8", "backslashreplace")])
            emit(result if as_json else f"Exported {result['count']} cookies to {args.file}", as_json)
        else:
            emit(result["cookies"], True)
        return
    if getattr(args, "from_browser", None):
        payload["fromBrowser"] = args.from_browser
        if not getattr(args, "include_sso", True):
            payload["includeSso"] = False
        if getattr(args, "allow_anonymous_import", False):
            payload["allowAnonymousImport"] = True
        if getattr(args, "include_storage", False):
            payload["includeStorage"] = True
        if getattr(args, "parts", None):
            payload["parts"] = [part.strip() for part in args.parts.split(",") if part.strip()]
    elif args.from_cdp:
        payload["fromCdp"] = args.from_cdp
        if getattr(args, "include_storage", False):
            payload["includeStorage"] = True
        if not getattr(args, "include_sso", True):
            payload["includeSso"] = False
    elif args.file:
        data = json_source(None, args.file, "cookies import FILE")
        payload["cookies"] = data.get("cookies", data) if isinstance(data, dict) else data
    else:
        raise SystemExit("cookies import needs --from-browser NAME, a JSON file, or --from-cdp URL")
    result = client.call("cookies", payload)
    message = f"Imported {result['imported']} cookies for {', '.join(result['domains']) or 'no domains'}" if "imported" in result else f"From {result['browser']} [{result['sourceProfile']}]:"
    if result.get("v20Skipped"):
        message += f" ({result['v20Skipped']} App-Bound cookie(s) skipped)"
    for warning in result.get("warnings", []):
        message += "\n! " + warning
    rejected = result.get("rejected") or []
    if rejected:  # #87: names and reasons of cookies the browser refused, never values
        message += f"\n! The browser refused {len(rejected)} cookie(s): " + ", ".join(f"{r['name']} on {r['domain']} ({r['reason']})" for r in rejected[:6])
    storage = result.get("storage")
    if isinstance(storage, dict):
        for origin in storage.get("origins", []):
            message += f"\nCopied {origin['keys']} localStorage item(s) for {origin['origin']}"
            for database in origin.get("databases", []):
                message += f"\n  IndexedDB {database['name']}: {database['records']} record(s)" + "".join(f", {count} left out ({reason})" for reason, count in database.get("left", {}).items())
            if origin.get("session"):
                message += f"\n  {origin['session']['keys']} sessionStorage item(s) are in page {origin['session']['page']}; go on in that tab"
        for skip in storage.get("skipped", []):
            message += f"\n! No site storage for {skip['domain']}: {skip['reason']}"
    for part, count in (("bookmarks", lambda r: f"{r['added']} new, {r['known']} there already, in the folder {r['folder']}"), ("history", lambda r: f"{r['visits']} visits of {r['pages']} new pages")):
        report = result.get(part)
        if isinstance(report, dict):
            message += f"\n! No {part}: {report['skipped']}" if "skipped" in report else f"\n{part.capitalize()}: {count(report)}"
    emit(result if as_json else message, as_json)
