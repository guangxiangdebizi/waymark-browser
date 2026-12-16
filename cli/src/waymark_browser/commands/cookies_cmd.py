"""CLI cookies subcommand handler (sources, export, import including --from-browser)."""
from __future__ import annotations

import argparse
import json
from typing import Any, Callable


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
            with open(args.file, "w", encoding="utf-8") as handle:
                json.dump(result["cookies"], handle, ensure_ascii=False, indent=2)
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
    elif args.from_cdp:
        payload["fromCdp"] = args.from_cdp
    elif args.file:
        with open(args.file, encoding="utf-8") as handle:
            data = json.load(handle)
        payload["cookies"] = data.get("cookies", data) if isinstance(data, dict) else data
    else:
        raise SystemExit("cookies import needs --from-browser NAME, a JSON file, or --from-cdp URL")
    result = client.call("cookies", payload)
    message = f"Imported {result['imported']} cookies for {', '.join(result['domains']) or 'no domains'}"
    if result.get("v20Skipped"):
        message += f" ({result['v20Skipped']} App-Bound cookie(s) skipped)"
    for warning in result.get("warnings", []):
        message += "\n! " + warning
    emit(result if as_json else message, as_json)
