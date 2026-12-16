"""CLI handler for native dual-track workflow plugins, capability slots, and breakers."""
from __future__ import annotations

import argparse
from typing import Any, Callable


def run_plugin_cmd(client: Any, args: argparse.Namespace, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    action = args.action
    payload: dict[str, Any] = {"action": "breaker_status" if action == "breakers" else action}
    if getattr(args, "name", None):
        payload["name"] = args.name
    if getattr(args, "dry_run", False):
        payload["dryRun"] = True
    if getattr(args, "slot", None):
        payload["slot"] = args.slot
    if getattr(args, "provider", None):
        payload["provider"] = args.provider
    if getattr(args, "profile", None):
        payload["profile"] = args.profile
    res = client.call("plugins", payload)
    if as_json:
        emit(res, True)
        return
    if action == "list":
        rows = res.get("plugins", [])
        emit("\n".join(f"{p['id']:<28} {p['version']:<8} {p.get('description', '')}" for p in rows) or "No workflow plugins found.", False)
    elif action == "breakers":
        rows = res.get("breakers", [])
        emit("\n".join(f"{b['profile']:<16} {b['state']:<8} writes/hr={b['writesLastHour']}" for b in rows) or "No active circuit breakers.", False)
    else:
        emit(res, True)
