"""Extended Waymark CLI helpers: statistics formatting, batch execution, and profile persona tools."""
from __future__ import annotations

import argparse
from datetime import datetime
from typing import Any, Callable

from .cli_input import json_source
from .client import Client, UsageError
from .commands.profiles_cmd import add_lifecycle_args, run_lifecycle, wants_lifecycle
from .profile_output import show_profile_health, show_profiles


def fmt_time(ts: str) -> str:
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().strftime("%m-%d %H:%M:%S")
    except ValueError:
        return ts


def fmt_duration(ms: float) -> str:
    seconds = (ms or 0) / 1000
    if seconds < 60:
        return f"{seconds:.0f}s"
    if seconds < 3600:
        return f"{seconds / 60:.0f}m"
    return f"{seconds / 3600:.1f}h"


def show_agents(tree: dict) -> str:
    if not tree.get("agents"):
        return "No agent activity in this period."
    lines = []
    for agent in tree["agents"]:
        ids = ", ".join(f"{k}:{v}" for k, v in agent.get("identity", {}).items())
        lines.append(f"{agent['label']:<16} sessions {len(agent['sessions']):>3}  actions {agent['actions']:>5}  failed {agent['failures']:>4}  last {fmt_time(agent['lastSeen'])}  [{ids}]")
    return "\n".join(lines)


def show_sessions(tree: dict, agent: str | None = None) -> str:
    rows = []
    for item in tree.get("agents", []):
        if agent and item["agent"] != agent:
            continue
        for session in item["sessions"]:
            rows.append(session)
    rows.sort(key=lambda s: s["end"], reverse=True)
    if not rows:
        return "No sessions."
    out = []
    for s in rows:
        flag = " (inferred)" if s.get("inferred") else ""
        out.append(f"{fmt_time(s['end'])}  {s['agentLabel']:<12} {s['label'][:40]:<40}{flag}\n"
                   f"    key {s['key']}  {s['actions']} actions, {s['failures']} failed, {len(s['tabs'])} tabs, {fmt_duration(s['durationMs'])}"
                   + (f"  window {s['window']}" if s.get("window") else "") + (f"\n    {' · '.join(s['hosts'][:6])}" if s.get("hosts") else ""))
    return "\n".join(out)


def show_session(detail: dict, show_audit_fn: Callable[[list], str]) -> str:
    s = detail["session"]
    lines = [f"{s['agentLabel']} · {s['label']}  ({s['identity']}{', inferred' if s.get('inferred') else ''})",
             f"{fmt_time(s['start'])} -> {fmt_time(s['end'])}  {s['actions']} actions, {s['failures']} failed, ~{s['tokensEstimated']} tokens (estimate)"]
    for tab in detail.get("tabs", []):
        opened = "opened here" if tab.get("openedHere") else (f"opened by {tab['openedBy']}" if tab.get("openedBy") else "existing tab")
        lines.append(f"  tab {tab['pageId']:>3}  {opened:<20} {(tab.get('lastUrl') or '')[:80]}")
    lines.append("")
    lines.append(show_audit_fn(list(reversed(detail.get("timeline", [])))))
    return "\n".join(lines)


METRIC_LABELS = {
    "calls": "AI steps (tool calls)", "actions": "Browser actions", "successRate": "Action success %", "sessions": "Sessions", "agents": "Agents",
    "ocrRuns": "ddddocr runs", "ocrSolved": "ddddocr solved", "challengesDetected": "CAPTCHAs / bot walls", "humanHandoffs": "Handed to a person",
    "pointerPaths": "Human pointer paths", "humanKeystrokes": "Human-typed characters", "idleMoves": "Idle behaviour steps", "pacingSeconds": "Pacing wait (s)",
    "tokensBrowserIo": "Browser I/O tokens", "tokensReported": "Tokens reported by agents", "tokensSavedCaptcha": "Tokens saved: CAPTCHAs",
    "tokensSavedDiffs": "Tokens saved: diffs", "tokensSavedBatch": "Tokens saved: micro-action batch",
    "tokensSavedVsScreenshots": "Tokens saved: text vs screenshots", "tokensSavedTruncation": "Tokens not sent: read limit",
    "tokensWastedRedundantSnapshots": "Tokens wasted: repeat snapshots", "thinkSeconds": "Agent thinking (s)", "browserSeconds": "Browser execution (s)",
}


def show_stats(report: dict, suggestions_only: bool = False) -> str:
    lines = []
    if not suggestions_only:
        lines.append(f"Waymark insights, last {report['range']['days']} days" + (f" · agent {report['filter']['agent']}" if report.get("filter", {}).get("agent") else ""))
        for metric in report["metrics"]:
            if metric["id"] in METRIC_LABELS:
                est = "  (estimate)" if metric.get("estimate") else ""
                lines.append(f"  {METRIC_LABELS[metric['id']]:<36} {metric['value']:>10}{est}")
        if report.get("agents"):
            lines.append("")
            lines.append("  Agent            sessions  actions  success  steps/session  tokens/session(est)")
            for a in report["agents"]:
                lines.append(f"  {a['label']:<16} {a['sessions']:>8} {a['actions']:>8} {a['successRate']:>7}% {a['avgStepsPerSession']:>14} {a['tokensPerSession']:>20}")
        lines.append("")
    recs = report.get("recommendations", [])
    lines.append("Suggestions:" if recs else "Suggestions: none")
    for rec in recs:
        params = ", ".join(f"{k}={v}" for k, v in rec.get("params", {}).items())
        lines.append(f"  [{rec['severity']}] {rec['id']}  {params}")
    return "\n".join(lines)


def add_ext_parsers(sub: Any, page_arg: Callable[[str], Any]) -> None:
    p = sub.add_parser("passwords", help="saved sign-ins: show or change the settings, list or remove what is kept (no credentials)")
    p.add_argument("--enabled", choices=["on", "off"], help="use saved sign-ins when a task needs them")
    p.add_argument("--auto-save", choices=["on", "off"], help="keep a sign-in that worked")
    p.add_argument("--approval", choices=["auto", "ask"], help="ask: a person approves every use (default: auto)")
    p.add_argument("--list", action="store_true", dest="list_sign_ins", help="list the saved sign-ins, accounts shown in part")
    p.add_argument("--rename", metavar="ID", help="correct the account name of one saved sign-in; asks for the whole name")
    p.add_argument("--account", metavar="NAME", help="the whole account name for --rename, instead of being asked")
    p.add_argument("--remove", metavar="ID", help="remove one saved sign-in by the id from --list")

    p = sub.add_parser("secrets", help="show how stored passwords and sessions are protected, or change their key")
    p.add_argument("--rotate", action="store_true", help="make a new key and seal everything with it again")

    from .commands.network_cmd import add_network
    add_network(sub)
    p = sub.add_parser("profiles", help="list profiles, rotate persona, or run 468-dim FP-Agent benchmark")
    p.add_argument("--configure", metavar="NAME", help="update a named profile; route changes close its tabs")
    p.add_argument("--browser-mode", dest="patch_browserMode", choices=("original", "compat", "kernel"),
                   help="with --configure: use the original engine policy, compatibility mode, or the local pinned kernel")
    p.add_argument("--park", metavar="NAME", help="release an idle named profile browser; keep tabs for lazy restoration")
    hints = {"engine": " (auto, chrome, edge, chromium, camoufox, firefox, electron)", "persona": " (auto, on, off)", "languages": ", most wanted first (zh-CN,zh,ja-JP); the time zone still follows geo", "device": ': JSON, or "gpu=RTX 5070,RTX 5080; screen=1536x864@1.25; cores=16; change=exit" (docs/profiles.md)'}
    hints["extensions"] = ": extension ids, comma-separated (--list-extensions); empty to take them all off"
    hints["direct-hosts"] = ": hosts that go around its proxy, comma-separated (intranet.example.com, *.corp.example.com, 10.0.0.0/8); empty to clear"
    for field in ("proxy", "direct-hosts", "geo", "engine", "persona", "languages", "extensions", "device", "label", "color", "typing"):
        p.add_argument("--" + field, dest="patch_" + {"direct-hosts": "directHosts"}.get(field, field), help="with --configure: new " + field + hints.get(field, ""))
    p.add_argument("--retire", metavar="NAME", help="retire this profile's persona and cookies, issuing a new device identity")
    p.add_argument("--region", metavar="CODE", help="optional target region code (US, JP, SG, ...)")
    p.add_argument("--benchmark", action="store_true", help="run 468-dim FP-Agent self-consistency benchmark across all profiles")
    p.add_argument("--health", action="store_true", help="navigation health: success rate, commit times, failures by layer, egress circuits, read outcomes")
    p.add_argument("--profile", dest="health_profile", metavar="NAME", help="with --health: only this profile")
    add_lifecycle_args(p)

    p = sub.add_parser("batch", help="execute a sequence of micro-actions in one call with human jitter", epilog=(
        "examples:\n"
        "  waymark batch --file steps.json                   # a JSON step array from a file (UTF-8, or UTF-16 as Windows PowerShell writes it)\n"
        "  waymark batch --file -                            # from stdin. In PowerShell prefer a file to inline JSON, @file or a pipe ($OutputEncoding re-encodes piped text)"))
    p.add_argument("steps", nargs="?", help="JSON array of steps, @file.json, or - for stdin")
    p.add_argument("--file", metavar="PATH", help="read the JSON step array from this file (- for stdin)")
    p.add_argument("--page", type=page_arg)
    p.add_argument("--budget-ms", type=int)
    p.add_argument("--continue-on-failure", action="store_true")

    p = sub.add_parser("scripts", help="turn repeated work into a script with inputs, prove it and run it", epilog=(
        "examples:\n"
        "  waymark scripts --synthesize --save refund        # from your last work and every session that did the same\n"
        "  waymark scripts --run refund --input order=1004 --input amount=12.50\n"
        "  waymark scripts --validate refund --input order=1005 --input amount=3   # after the page or the steps changed\n"
        "docs/scripts.md says what a script keeps and when it is trusted."))
    p.add_argument("--run", metavar="NAME", help="run a saved script; a new one proves itself first, for real, on a new tab")
    p.add_argument("--validate", metavar="NAME", help="run it for real on a new tab and check its end state")
    p.add_argument("--input", action="append", default=[], metavar="NAME=VALUE", help="with --run or --validate: a value for an input (repeat for more)")
    p.add_argument("--expect-text", metavar="TEXT", help="with --save or --synthesize: what the page shows when the work is done")
    p.add_argument("--save", metavar="NAME", help="save --steps JSON under this script name")
    p.add_argument("--steps", help="JSON step array, @file.json, or - for stdin")
    p.add_argument("--file", metavar="PATH", help="with --save: read the JSON step array from this file (- for stdin)")
    p.add_argument("--synthesize", action="store_true", help="make a script from past sessions; --save NAME keeps it")
    p.add_argument("--source-session", action="append", help="with --synthesize: a session that did the task (repeat for more)")
    p.add_argument("--delete", metavar="NAME", help="delete a saved script")
    p.add_argument("--page", type=page_arg)


def script_inputs(pairs: list[str]) -> dict[str, str]:
    values: dict[str, str] = {}
    for pair in pairs:
        name, sign, value = pair.partition("=")
        if not sign or not name:
            raise SystemExit(f"scripts: {pair!r} is not NAME=VALUE, e.g. --input order=1004")
        values[name] = value
    return values


def run_scripts_cmd(client: Client, args: argparse.Namespace, emit: Callable[[Any, bool], None]) -> int:
    payload: dict[str, Any] = {"action": "list"}
    expect = {"expect": {"text": args.expect_text}} if getattr(args, "expect_text", None) else {}
    if getattr(args, "run", None) or getattr(args, "validate", None):
        inputs = script_inputs(args.input)
        payload = {"action": "run" if args.run else "validate", "name": args.run or args.validate,
                   **({"inputs": inputs} if inputs else {}), **({"page": args.page} if args.page is not None else {})}
    elif getattr(args, "delete", None):
        payload = {"action": "delete", "name": args.delete}
    elif getattr(args, "synthesize", False):
        payload = {"action": "synthesize", **({"name": args.save} if args.save else {}), **({"session": args.source_session} if args.source_session else {}), **expect}
    elif getattr(args, "save", None):
        steps = json_source(args.steps, args.file, "scripts --steps") if args.steps or args.file else []
        payload = {"action": "save", "name": args.save, "steps": steps, **expect}
    res = client.call("scripts", payload)
    emit(res, True)
    return 0 if res.get("ok", True) else 1


def run_profiles_cmd(client: Client, args: argparse.Namespace, as_json: bool, emit: Callable[[Any, bool], None]) -> int:
    patch = {k[6:]: v for k, v in vars(args).items() if k.startswith("patch_") and v is not None}
    if patch.get("browserMode") == "original":
        patch["browserMode"] = ""
    if "directHosts" in patch:
        patch["directHosts"] = [host.strip() for host in patch["directHosts"].split(",") if host.strip()]
    if wants_lifecycle(args):
        if patch or args.configure or args.park or args.health or args.benchmark or args.retire:
            raise UsageError("a profile's create, copy, trash, group, template, export or import goes alone")
        return run_lifecycle(client, args, emit)
    if patch and not getattr(args, "configure", None):
        raise UsageError("profile changes require --configure NAME")
    if getattr(args, "park", None):
        if args.configure or args.health or args.benchmark or args.retire or args.region or args.health_profile:
            raise UsageError("--park cannot be combined with another profile action")
        emit(client.call("profiles", {"action": "park", "profile": args.park}), True)
    elif getattr(args, "configure", None):
        if not patch or args.health or args.benchmark or args.retire:
            raise UsageError("--configure needs at least one setting and no other action")
        emit(client.call("profiles", {"action": "configure", "profile": args.configure, **patch}), True)
    elif getattr(args, "benchmark", False):
        emit(client.call("profiles", {"action": "benchmark"}), True)
    elif getattr(args, "health", False):
        payload = {"action": "health", **({"profile": args.health_profile} if getattr(args, "health_profile", None) else {})}
        result = client.call("profiles", payload)
        emit(result if as_json else show_profile_health(result.get("profiles") or []), as_json)
    elif getattr(args, "retire", None):
        payload: dict[str, Any] = {"action": "retire", "profile": args.retire}
        if args.region:
            payload["region"] = args.region
        emit(client.call("profiles", payload), True)
    else:
        result = client.call("profiles", {})
        emit(result if as_json else show_profiles(result.get("profiles") or [], result.get("settings")), as_json)
    return 0


def run_batch_cmd(client: Client, args: argparse.Namespace, emit: Callable[[Any, bool], None]) -> int:
    steps = json_source(args.steps, args.file, "batch steps")
    if not isinstance(steps, list):
        raise SystemExit("batch needs a JSON array of steps")
    payload: dict[str, Any] = {"steps": steps}
    if args.page is not None:
        payload["page"] = args.page
    if args.budget_ms is not None:
        payload["budgetMs"] = args.budget_ms
    if args.continue_on_failure:
        payload["stopOnFailure"] = False
    res = client.call("batch", payload)
    emit(res, True)
    return 0 if res.get("ok") else 1
