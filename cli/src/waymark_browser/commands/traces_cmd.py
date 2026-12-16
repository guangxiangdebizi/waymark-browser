"""CLI handler for SFT / DPO training trace summary and JSONL export."""
from __future__ import annotations

import argparse
from typing import Any, Callable


def run_traces_cmd(client: Any, args: argparse.Namespace, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    payload: dict[str, Any] = {"action": args.action}
    if args.action == "export":
        payload["format"] = args.format
        payload["days"] = args.days
        if getattr(args, "trace_session", None):
            payload["session"] = args.trace_session
        if args.only_success:
            payload["onlySuccess"] = True
        if args.no_redact:
            payload["redact"] = False
    else:
        payload["days"] = args.days
    res = client.call("traces", payload)
    if args.action == "export" and args.out:
        content = "\n".join(res.get("lines", [])) + ("\n" if res.get("lines") else "")
        with open(args.out, "w", encoding="utf-8") as handle:
            handle.write(content)
        emit(res if as_json else f"Exported {res['count']} {res['format'].upper()} records to {args.out}", as_json)
        return
    emit(res, True)
