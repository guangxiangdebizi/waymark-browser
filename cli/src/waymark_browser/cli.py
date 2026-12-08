"""`waymark` command line."""
from __future__ import annotations

import argparse
import codecs
import os
import re
import json
import subprocess
import sys
from datetime import datetime
from itertools import zip_longest
from typing import Any, Callable, Optional

from . import __version__, app, bridge, identity, neo_tools
from .client import Client, WaymarkError, exit_code

# --ascii (or WAYMARK_ASCII=1, or an output stream that cannot hold Unicode): JSON with \uXXXX escapes, text with
# backslash escapes. Both decode back to the original in any code page.
OUTPUT = {"ascii": False}


def setup_streams(env: Optional[dict] = None) -> None:
    """Run first, before argument parsing can print anything.

    UTF-8 by default (Windows consoles and pipes otherwise use the ANSI code page, e.g. GBK, and an emoji or a
    private-use character in a page title raised UnicodeEncodeError). An explicit PYTHONIOENCODING is respected: only
    its error handler is made safe, so characters it cannot hold are escaped instead of failing.
    """
    env = os.environ if env is None else env
    explicit = env.get("PYTHONIOENCODING", "")
    for name in ("stdin", "stdout", "stderr"):
        stream = getattr(sys, name, None)
        if not hasattr(stream, "reconfigure"):
            continue
        try:
            if not explicit:
                stream.reconfigure(encoding="utf-8", errors="replace" if name == "stdin" else "backslashreplace")
            elif ":" not in explicit and name != "stdin":
                stream.reconfigure(errors="backslashreplace")
        except (LookupError, ValueError, OSError):
            pass


def unicode_stream(stream: Any) -> bool:
    encoding = getattr(stream, "encoding", None)
    if not encoding:
        return True  # in-memory streams (tests) hold any text
    try:
        return codecs.lookup(encoding).name.startswith("utf")
    except LookupError:
        return False


def wants_ascii(args: argparse.Namespace, env: Optional[dict] = None) -> bool:
    env = os.environ if env is None else env
    return bool(getattr(args, "ascii", False)) or env.get("WAYMARK_ASCII", "").lower() in ("1", "true", "yes") or not unicode_stream(sys.stdout)


def emit(value: Any, as_json: bool) -> None:
    if as_json or not isinstance(value, str):
        print(json.dumps(value, ensure_ascii=OUTPUT["ascii"], indent=2))
    else:
        print(value.encode("ascii", "backslashreplace").decode("ascii") if OUTPUT["ascii"] else value)


def read_text(path: str) -> str:
    """A file's text (- is stdin). UTF-8, UTF-8 with BOM and UTF-16 with BOM (what Windows PowerShell 5's > and
    Out-File write) are all understood."""
    data = sys.stdin.buffer.read() if path == "-" and hasattr(sys.stdin, "buffer") else None
    if data is None:
        if path == "-":
            return sys.stdin.read()
        try:
            with open(path, "rb") as handle:
                data = handle.read()
        except OSError as error:
            raise SystemExit(f"cannot read {path}: {error.strerror or error}")
    if data.startswith(codecs.BOM_UTF16_LE) or data.startswith(codecs.BOM_UTF16_BE):
        return data.decode("utf-16")
    return data.decode("utf-8-sig")


# ----- arguments for `waymark call`: JSON, @FILE, - (stdin), key=value, key:=json, key==text

PAIR = re.compile(r"^([A-Za-z_]\w*(?:\.\w+)*)(:=|==|=)(.*)$", re.S)


def schema_types(prop: Any) -> set:
    """JSON Schema types a property allows (type, or the branches of anyOf / oneOf)."""
    found: set = set()
    if not isinstance(prop, dict):
        return found
    kind = prop.get("type")
    if isinstance(kind, str):
        found.add(kind)
    elif isinstance(kind, list):
        found.update(kind)
    for key in ("anyOf", "oneOf", "allOf"):
        for branch in prop.get(key) or []:
            found |= schema_types(branch)
    return found


def coerce(raw: str, prop: Any) -> Any:
    """key=value takes the type the tool's schema gives the key: page=2 is a number, mine=true a boolean, grep=2026
    stays text (grep is a string). Keys the schema does not describe stay text."""
    types = schema_types(prop)
    if not types:
        return raw
    if types & {"integer", "number"}:
        if re.fullmatch(r"-?\d+", raw):
            return int(raw)
        if "number" in types and re.fullmatch(r"-?\d+\.\d*|-?\.\d+", raw):
            return float(raw)
    if "boolean" in types and raw.lower() in ("true", "false"):
        return raw.lower() == "true"
    if types & {"array", "object"} and "string" not in types:
        try:
            return json.loads(raw)
        except json.JSONDecodeError:
            return raw
    return raw


def parse_call_args(tokens: list, tool: Optional[str] = None, tools: Optional[Callable[[], list]] = None) -> dict:
    """The arguments of `waymark call TOOL ...` in any of the forms that survive a shell:

    - one JSON object as before, '{"page": 2}'; or @args.json (a file); or - (read the JSON from stdin)
    - key=value (typed by the tool's schema), key:=json (a raw JSON value), key==text (always text);
      a dotted key nests: fields.e4=Tom gives {"fields": {"e4": "Tom"}}
    The forms combine: @base.json page=3 overrides page.
    """
    result: dict = {}
    rest = list(tokens)
    if rest and (rest[0] == "-" or rest[0].startswith("@") or rest[0].lstrip().startswith("{")):
        first = rest.pop(0)
        source = "stdin" if first == "-" else first[1:] if first.startswith("@") else "the argument"
        text = read_text("-") if first == "-" else read_text(first[1:]) if first.startswith("@") else first
        try:
            data = json.loads(text)
        except json.JSONDecodeError as error:
            raise SystemExit(f"Arguments must be JSON ({source}): {error}. PowerShell drops the inner quotes of '{{\"page\": 2}}': write the JSON to a file and pass @file.json, or use key=value (page=2).")
        if not isinstance(data, dict):
            raise SystemExit(f"Arguments must be a JSON object such as {{\"page\": 2}} ({source})")
        result.update(data)
    pairs = []
    for token in rest:
        match = PAIR.match(token)
        if not match:
            raise SystemExit(f"call: {token!r} is not key=value. Arguments are JSON, @FILE, - (stdin), or key=value / key:=json / key==text, e.g. waymark call wait page=2 ms=6000")
        pairs.append(match.groups())
    props: dict = {}
    if tools and any(sep == "=" for _, sep, _ in pairs):
        found = next((item for item in tools() if item.get("name") == tool), None)
        props = ((found or {}).get("inputSchema") or {}).get("properties") or {}
    for key, sep, raw in pairs:
        if sep == ":=":
            try:
                value = json.loads(raw)
            except json.JSONDecodeError as error:
                raise SystemExit(f"call: {key}:= needs a JSON value ({error}), e.g. fields:='{{\"e4\": \"Tom\"}}'")
        elif sep == "==":
            value = raw
        else:
            value = coerce(raw, props.get(key) if "." not in key else None)
        target = result
        *parents, last = key.split(".")
        for part in parents:
            target = target.setdefault(part, {})
            if not isinstance(target, dict):
                raise SystemExit(f"call: {key} nests inside {part}, which is not an object")
        target[last] = value
    return result


# ----- PAGE is optional: left out, the app uses the tab this agent session worked in last.

PAGE_WORDS = ("current", "opened", "active")


def page_arg(text: str) -> Any:
    """argparse type for PAGE: a tab id becomes a number; anything else is kept as given (see fix_positionals)."""
    return int(text) if text.isdigit() else text


def is_page(value: Any) -> bool:
    if isinstance(value, int):
        return True
    text = str(value)
    return text.isdigit() or text.lower() in PAGE_WORDS or (text.lower().startswith("url:") and len(text) > 4)


# The positionals after PAGE, per command. `waymark click e12` puts e12 in PAGE first; it is moved along here.
AFTER_PAGE = {"click": ["ref"], "hover": ["ref"], "drag": ["ref"], "goto": ["target"], "select": ["ref", "option"], "type": ["text"],
              "paste": ["ref", "text"], "press": ["key"], "scroll": ["direction"], "eval": ["expression"],
              "download": ["target"], "fill": ["pairs"]}


def fix_positionals(args: argparse.Namespace) -> None:
    names = AFTER_PAGE.get(args.command)
    page = getattr(args, "page", None)
    if page is None or is_page(page):
        return
    if names is None:
        raise SystemExit(f"{args.command}: {page!r} is not a PAGE. PAGE is a tab id (e.g. 3), current, opened, active or url:<part of the address>; leave it out to use your current tab.")
    values = [page]
    for name in names:
        value = getattr(args, name, None)
        if isinstance(value, list):
            values.extend(value)
        elif value is not None:
            values.append(value)
    args.page = None
    if names == ["pairs"]:
        args.pairs = values
        return
    if len(values) > len(names):
        raise SystemExit(f"{args.command}: {page!r} is not a PAGE (a tab id such as 3, current, opened, active or url:...)")
    for name, value in zip_longest(names, values):
        setattr(args, name, value)


def with_page(args: argparse.Namespace, arguments: dict) -> dict:
    """Tool arguments with page first when one was given; without it the app picks the session's current tab."""
    page = getattr(args, "page", None)
    return {"page": page, **arguments} if page is not None else dict(arguments)


def fmt_time(ts: str) -> str:
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().strftime("%m-%d %H:%M:%S")
    except ValueError:
        return ts


def show_status(status: dict) -> str:
    pending = [job for job in status.get("challenges", []) if job["status"] in ("detected", "ai_recovery_required", "human_required")]
    clipboard = "isolated" if status.get("clipboardProvider", "").endswith("virtual") else "system"
    lines = [
        f"State        {'PAUSED by user' if status.get('paused') else ('busy' if status.get('busy') else 'ready')}",
        f"Session      {status.get('session')}",
        f"Tabs         {status.get('tabs')}",
        f"Clipboard    {clipboard}",
        f"Ambient mouse {'on' if status.get('ambientMouse', {}).get('enabled') else 'off'}",
        f"Actions today {status.get('todayActions')}",
        f"Challenges   {len(pending)} waiting" + "".join(f"\n  - {job['status']} {job['origin']} ({job['id'][:8]})" for job in pending),
        f"MCP          {status.get('mcp')}",
    ]
    return "\n".join(lines)


def read_script(args: argparse.Namespace) -> str:
    if bool(args.expression) == bool(args.file):
        raise SystemExit("eval needs an EXPRESSION or --file PATH, e.g. waymark eval 3 'document.title'")
    if args.file == "-":
        return sys.stdin.read()
    if args.file:
        with open(args.file, encoding="utf-8") as handle:
            return handle.read()
    return args.expression


def save_download(client: Client, record: dict, output: str, force: bool) -> str:
    """Bring a saved download to this machine in parts, check its SHA-256, then write it (never run it)."""
    import base64
    import hashlib
    import os
    parts, offset, digest = [], 0, hashlib.sha256()
    while True:
        chunk = client.call("download", {"action": "get", "id": record["id"], "offset": offset})
        data = base64.b64decode(chunk["base64"])
        parts.append(data)
        digest.update(data)
        offset += len(data)
        if chunk.get("done") or not data:
            break
    if offset != record["bytes"] or digest.hexdigest() != record["sha256"]:
        raise WaymarkError(f"Download {record['id']} arrived incomplete or changed (got {offset} of {record['bytes']} bytes); nothing was written")
    if output == "-":
        sys.stdout.flush()
        for data in parts:
            sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()
        return "stdout"
    target = os.path.join(output, os.path.basename(record["name"])) if os.path.isdir(output) or output.endswith(("/", "\\")) else output
    if os.path.exists(target) and not force:
        raise WaymarkError(f"{target} already exists; pass --force to overwrite it")
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    with open(target, "wb") as handle:
        for data in parts:
            handle.write(data)
    return target


def describe_download(record: dict, saved: str | None) -> str:
    lines = [f"Downloaded {record['name']} ({record['bytes']} bytes, sha256 {record['sha256'][:16]}..., scan: {record['scan']})  id {record['id']}"]
    if record.get("status") != "saved":
        lines.append(f"QUARANTINED: {record.get('note')}")
        return "\n".join(lines)
    lines.append(f"  on the app's machine: {record.get('path')}")
    if saved:
        lines.append(f"  written here: {saved}")
    if record.get("executable"):
        lines.append("  warning: this is a program, script or installer type. Waymark did not open it; do not run it unless you trust where it came from.")
    if record.get("scan") == "not-scanned":
        lines.append("  note: not scanned for malware (no scanner configured; see docs/downloads.md).")
    return "\n".join(lines)


def show_downloads(records: list) -> str:
    if not records:
        return "No downloads."
    return "\n".join(f"{item['id']}  {item['bytes']:>10}  {item['scan']:<11} {'QUARANTINED ' if item.get('status') != 'saved' else ''}{'[program] ' if item.get('executable') else ''}{item['name']}" for item in records)


def describe_shot(shot: dict) -> str:
    size = f"{shot['width']}x{shot['height']}, " if shot.get("width") else ""
    where = shot.get("savedTo") or shot.get("path") or "stdout"
    return f"Saved {where} ({size}{shot.get('bytes')} bytes)" + (f"\nnote: {shot['note']}" if shot.get("note") else "")


def show_read(page: dict, args: argparse.Namespace) -> str:
    text = page["text"]
    if page.get("matches") is not None and not text:
        return f"No lines match {args.grep!r}."
    if page.get("truncated"):
        hint = f"waymark read {str(args.page) + ' ' if args.page is not None else ''}--offset {page['nextOffset']}" + (f" --grep {args.grep!r}" if args.grep else "") + (" --html" if args.html else "")
        total = page.get("totalLength", page.get("sourceLength") if not args.grep else "the matching")
        text += f"\n[truncated: {page.get('nextOffset')} of {total} characters shown so far; continue with `{hint}`]"
    if page.get("idle"):
        text += f"\n[note: idle behaviour left this page at {page['idle'].get('url')} ({page['idle'].get('restored')})]"
    return text


def opened_by(tab: dict) -> str:
    who = tab.get("openedBy") or {}
    if not who.get("agent"):
        return ""
    return f"  [opened by {who['agent']}" + (f" / {who['window']}" if who.get("window") else "") + "]"


def is_mine(tab: dict, who: Any) -> bool:
    opener = tab.get("openedBy") or {}
    agent = getattr(who, "agent", None)
    return bool(agent and opener.get("agent") == agent and (not getattr(who, "session", None) or opener.get("session") == who.session))


def show_tabs(tabs: list, who: Any = None, mine_only: bool = False) -> str:
    if not tabs:
        return "No tabs you opened." if mine_only else "No tabs."
    return "\n".join(f"{'*' if tab.get('active') else ' '} {tab['id']:>3}  {tab.get('title') or '(untitled)'}{'  [profile ' + tab['profile'] + ']' if tab.get('profile') else ''}{tab_error(tab)}{opened_by(tab)}{' (yours)' if who is not None and is_mine(tab, who) else ''}\n       {tab.get('url')}" for tab in tabs)


def tab_error(tab: dict) -> str:
    """A tab kept after a failed open (keepOnError) is marked, so it is not taken for a working page."""
    return f"  [error {tab['error']}]" if tab.get("error") else ""


def show_task_tabs(tabs: dict) -> str:
    """Task-sectioned tabs. A degraded browser is reported even when the last known tabs are still listed."""
    sections = [("Mine", "mine"), ("Other agents", "otherAgents"), ("User", "user")]
    lines = [f"{title}:\n{show_tabs(tabs[key])}" for title, key in sections if tabs.get(key)]
    if tabs.get("degraded"):
        lines.insert(0, "Browser degraded." + (" These are the last known tabs; Waymark is reconnecting and they may be out of date." if lines else ""))
    return "\n".join(lines) or "No tabs."


def show_profiles(profiles: list) -> str:
    """One profile per line: name, label, open tabs, how it reaches the network, and where its data is (no passwords)."""
    if not profiles:
        return "No profiles."
    width = max(len(item.get("name", "")) for item in profiles) + 2
    lines = []
    for item in profiles:
        label = f" ({item['label']})" if item.get("label") and item.get("label") != item.get("name") else ""
        tabs = item.get("tabs", 0)
        lines.append(f"{item.get('name', '?'):<{width}}{tabs} tab{'' if tabs == 1 else 's'}{label}\n{'':<{width}}network: {item.get('proxy')}\n{'':<{width}}data: {item.get('dir')}")
    lines.append("Open a tab in a profile: waymark open URL --profile NAME. Profiles are declared in the settings file (docs/profiles.md).")
    return "\n".join(lines)


def collapse_started(events: list) -> list:
    """Drop "started" rows that already have a matching completion (input is newest first)."""
    completed: dict = {}
    result = []
    for event in events:
        key = (event.get("pageId"), event["action"])
        if event["status"] in ("success", "failure"):
            completed[key] = completed.get(key, 0) + 1
        elif event["status"] == "started" and completed.get(key):
            completed[key] -= 1
            continue
        result.append(event)
    return result


def show_audit(events: list) -> str:
    rows = []
    for event in reversed(collapse_started([e for e in events if e["action"] != "tabs.list"])):
        where = (event.get("after") or event.get("before") or {}).get("url", "")
        target = event.get("target") or {}
        detail = target.get("ref") or target.get("url") or target.get("key") or ""
        status = {"success": "ok", "failure": "FAIL", "info": "-", "started": "..."}.get(event["status"], event["status"])
        line = f"{fmt_time(event['timestamp'])}  {status:<4} {event['action']:<16} {str(detail)[:40]:<40} {where[:70]}"
        if event.get("error"):
            line += f"\n{'':20}{event['error'].splitlines()[0][:120]}"
        rows.append(line)
    return "\n".join(rows) or "No events."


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


def show_session(detail: dict) -> str:
    s = detail["session"]
    lines = [f"{s['agentLabel']} · {s['label']}  ({s['identity']}{', inferred' if s.get('inferred') else ''})",
             f"{fmt_time(s['start'])} -> {fmt_time(s['end'])}  {s['actions']} actions, {s['failures']} failed, ~{s['tokensEstimated']} tokens (estimate)"]
    for tab in detail.get("tabs", []):
        opened = "opened here" if tab.get("openedHere") else (f"opened by {tab['openedBy']}" if tab.get("openedBy") else "existing tab")
        lines.append(f"  tab {tab['pageId']:>3}  {opened:<20} {(tab.get('lastUrl') or '')[:80]}")
    lines.append("")
    lines.append(show_audit(list(reversed(detail.get("timeline", [])))))
    return "\n".join(lines)


METRIC_LABELS = {
    "calls": "AI steps (tool calls)", "actions": "Browser actions", "successRate": "Action success %", "sessions": "Sessions", "agents": "Agents",
    "ocrRuns": "ddddocr runs", "ocrSolved": "ddddocr solved", "challengesDetected": "CAPTCHAs / bot walls", "humanHandoffs": "Handed to a person",
    "pointerPaths": "Human pointer paths", "humanKeystrokes": "Human-typed characters", "idleMoves": "Idle behaviour steps", "pacingSeconds": "Pacing wait (s)",
    "tokensBrowserIo": "Browser I/O tokens", "tokensReported": "Tokens reported by agents", "tokensSavedCaptcha": "Tokens saved: CAPTCHAs",
    "tokensSavedDiffs": "Tokens saved: diffs", "tokensSavedVsScreenshots": "Tokens saved: text vs screenshots", "tokensSavedTruncation": "Tokens not sent: read limit",
    "tokensWastedRedundantSnapshots": "Tokens wasted: repeat snapshots", "thinkSeconds": "Agent thinking (s)", "browserSeconds": "Browser execution (s)",
}


def show_stats(report: dict, suggestions_only: bool = False) -> str:
    lines = []
    if not suggestions_only:
        lines.append(f"Waymark insights, last {report['range']['days']} days" + (f" · agent {report['filter']['agent']}" if report.get("filter", {}).get("agent") else ""))
        for metric in report["metrics"]:
            if metric["id"] in METRIC_LABELS:
                est = "  (estimate)" if metric.get("estimate") else ""
                lines.append(f"  {METRIC_LABELS[metric['id']]:<34} {metric['value']:>10}{est}")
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


AUTH_STATES = {"logged_in": "logged in", "logged_out": "logged out", "unknown": "unknown", "skipped": "skipped"}


def auth_expires(item: dict) -> str:
    """EXPIRES: when the session cookie runs out (the site may end the session sooner), "session" for a cookie that
    lasts as long as the browser keeps it, "-" when signed out or unknown."""
    if item.get("state") in ("logged_out", "skipped"):
        return "-"
    session = item.get("session") or {}
    if session.get("expiresIn"):
        return "expired" if session["expiresIn"] == "expired" else f"in {session['expiresIn']}"
    if session.get("kind") in ("browser-session", "mixed"):
        return "session"
    return "-"


def auth_how(item: dict) -> str:
    if item.get("state") == "skipped":
        reasons = {"human_takeover": "skipped: a person is solving a challenge on this site", "waymark": "skipped: Waymark's own server"}
        return reasons.get(item.get("reason"), f"skipped: {item.get('reason')}")
    if (item.get("hint") or "").startswith("No recipe"):
        return "no recipe (add one or pass a URL)"
    how = item.get("evidence") or item.get("error") or ""
    notes = []
    if item.get("confidence") and item["confidence"] != "high":
        notes.append(f"{item['confidence']} confidence")
    if item.get("recipe") == "unverified":
        notes.append("recipe not yet verified")
    if item.get("cached"):
        notes.append("from the last 60 s")
    return how + (f"  [{', '.join(notes)}]" if notes else "")


def describe_restore(restore: dict) -> str:
    snapshot = restore.get("snapshot")
    if snapshot == "none":
        return "No session-cookie snapshot was found when Waymark started: sites that keep you signed in with browser-session cookies need signing in again."
    if snapshot == "stale":
        return f"The session-cookie snapshot was too old ({restore.get('snapshotAge', 'over 30 days')}) and was not restored."
    if snapshot == "disabled":
        return "Session cookies are not kept across restarts (browser.persistSessionCookies is off)."
    age = f" from a snapshot {restore['snapshotAge']} old" if restore.get("snapshotAge") else ""
    return f"Session cookies restored at {fmt_time(restore.get('restoredAt', ''))}{age} ({restore.get('restored', 0)} cookies)."


def show_auth(result: dict) -> str:
    """One row per site: SITE, STATE, EXPIRES, HOW (what was asked and answered). Never cookie values."""
    lines = []
    if result.get("profile"):
        others = [name for name in result.get("profiles") or [] if name != result["profile"]]
        lines.append(f"Profile {result['profile']}" + (f" (others: {', '.join(others)}; --profile NAME)" if others else ""))
    if result.get("cookieRestore"):
        lines.append(describe_restore(result["cookieRestore"]))
    sites = result.get("sites") or []
    if not sites:
        lines.append("No sites to check: no site with a recipe has cookies, and auth.sites is empty. Name some: waymark auth github.com")
    else:
        rows = [(item.get("site", "?"), AUTH_STATES.get(item.get("state"), str(item.get("state"))), auth_expires(item), item.get("account") or "", auth_how(item)) for item in sites]
        width = max(20, max(len(row[0]) for row in rows) + 2)
        account_width = max((len(row[3]) for row in rows), default=0)
        account_width = max(9, account_width + 2) if account_width else 0
        account_head = f"{'ACCOUNT':<{account_width}}" if account_width else ""
        lines.append(f"{'SITE':<{width}}{'STATE':<12}{'EXPIRES':<10}{account_head}HOW")
        for site, state, expires, account, how in rows:
            lines.append(f"{site:<{width}}{state:<12}{expires:<10}{f'{account:<{account_width}}' if account_width else ''}{how}".rstrip())
    for warning in result.get("warnings") or []:
        lines.append(f"warning: {warning}")
    return "\n".join(lines)


REF = re.compile(r"^e[0-9]+$")
FILL_EXAMPLE = "waymark fill 3 e4=Tom e5=tom@example.com   (or: waymark fill 3 e4 Tom e5 tom@example.com)"


def parse_fields(values: list[str]) -> list[dict]:
    """REF=VALUE or REF VALUE, mixed freely; a value may contain '=' (only the first one splits)."""
    fields, index = [], 0
    while index < len(values):
        token = values[index]
        ref, sep, value = token.partition("=")
        if sep and REF.match(ref):
            fields.append({"ref": ref, "value": value})
            index += 1
        elif REF.match(token):
            if index + 1 >= len(values):
                raise SystemExit(f"fill: {token} has no value. Use REF=VALUE or REF VALUE, e.g. {FILL_EXAMPLE}")
            fields.append({"ref": token, "value": values[index + 1]})
            index += 2
        else:
            raise SystemExit(f"fill: {token!r} is not a ref. Refs look like e12 (from `waymark snapshot PAGE`); use REF=VALUE or REF VALUE, e.g. {FILL_EXAMPLE}")
    if not fields:
        raise SystemExit(f"fill needs at least one field, e.g. {FILL_EXAMPLE}")
    return fields


def check_ref(ref: str) -> str:
    if not REF.match(ref):
        raise SystemExit(f"{ref!r} is not a ref: refs look like e12 and come from `waymark snapshot PAGE`.")
    return ref


POINT = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*$")


def number(value: float) -> Any:
    """Whole numbers go out as integers (182, not 182.0)."""
    return int(value) if float(value).is_integer() else value


def drag_arguments(args: argparse.Namespace) -> dict:
    """act arguments for `waymark drag`: where it ends is --to (a ref, or X,Y in viewport CSS pixels) or --dx/--dy."""
    example = "waymark drag 3 e7 --to e9, or waymark drag 3 e7 --dx 180"
    offset = args.dx is not None or args.dy is not None
    if offset and args.to is not None:
        raise SystemExit(f"drag: give --to or --dx/--dy, not both ({example})")
    if not offset and args.to is None:
        raise SystemExit(f"drag needs where to let go: --to REF, --to X,Y or --dx/--dy pixels ({example})")
    arguments: dict = {"kind": "drag", "ref": args.ref}
    if args.to is not None:
        point = POINT.match(args.to)
        if REF.match(args.to):
            arguments["to"] = args.to
        elif point:
            arguments["to"] = {"x": number(float(point.group(1))), "y": number(float(point.group(2)))}
        else:
            raise SystemExit(f"drag: --to {args.to!r} is neither a ref like e12 nor a point X,Y ({example})")
    for key in ("dx", "dy"):
        if getattr(args, key) is not None:
            arguments[key] = number(getattr(args, key))
    return arguments


def examples(*lines: str) -> str:
    return "examples:\n" + "\n".join(f"  {line}" for line in lines)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="waymark", description="Drive Waymark, the open-source browser for AI agents, from the terminal.",
                                     formatter_class=argparse.RawDescriptionHelpFormatter, epilog=examples(
                                         "waymark open https://example.com        # prints the new tab's id, e.g. 3",
                                         "waymark snapshot 3                      # elements with refs: [ref=e4] text \"Name\" empty",
                                         "waymark fill 3 e4=Tom e5=tom@example.com",
                                         "waymark click 3 e7",
                                         "waymark read 3 --grep price             # only the lines that mention price",
                                         "waymark read --grep price               # PAGE left out: the tab you used last",
                                         "waymark tabs --mine                     # the tabs you opened",
                                         "waymark call wait page=3 ms=2000        # any tool; key=value works in PowerShell too",
                                         "Run `waymark COMMAND --help` for each command's own examples."))
    parser.add_argument("--url", help="Waymark base URL (default $WAYMARK_URL or http://127.0.0.1:9510)")
    parser.add_argument("--json", action="store_true", help="print raw JSON")
    parser.add_argument("--agent", help="who is driving (default $WAYMARK_AGENT, else detected from the agent's environment, else 'human' in a terminal)")
    parser.add_argument("--session", help="session id to group commands under (default $WAYMARK_SESSION or the agent's own session id)")
    parser.add_argument("--window", help="label for your window or worker, e.g. 'codex #2' (default $WAYMARK_WINDOW)")
    parser.add_argument("--ascii", action="store_true", help="ASCII-only output: JSON with \\uXXXX escapes (also $WAYMARK_ASCII=1; automatic when the console cannot show Unicode)")
    parser.add_argument("--version", action="version", version=f"waymark-browser {__version__}")
    sub = parser.add_subparsers(dest="command", metavar="COMMAND")
    # Accept --json/--url after the subcommand too (`waymark audit --json`); SUPPRESS keeps the global value otherwise.
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--json", action="store_true", default=argparse.SUPPRESS, help="print raw JSON")
    common.add_argument("--url", default=argparse.SUPPRESS, help="Waymark base URL")
    common.add_argument("--agent", default=argparse.SUPPRESS, help="who is driving: claude-code, codex, workbuddy, human... (default $WAYMARK_AGENT or auto-detected)")
    common.add_argument("--session", default=argparse.SUPPRESS, help="your session id, kept across commands (default $WAYMARK_SESSION or the agent's own)")
    common.add_argument("--window", default=argparse.SUPPRESS, help="label of your window or worker (default $WAYMARK_WINDOW)")
    common.add_argument("--ascii", action="store_true", default=argparse.SUPPRESS, help="ASCII-only output (JSON escapes)")
    original_add_parser = sub.add_parser
    sub.add_parser = lambda *a, **k: original_add_parser(*a, parents=[common], formatter_class=argparse.RawDescriptionHelpFormatter, **k)  # type: ignore[method-assign]

    p = sub.add_parser("setup", help="install and build the Waymark desktop app")
    p.add_argument("--dir", help="install directory (default ~/.waymark/app)")
    p.add_argument("--ref", help="download a git tag, branch or commit instead of using the bundled source")
    p.add_argument("--archive", metavar="FILE", help="install from a local source .tar.gz with one top-level folder (git archive --format=tar.gz --prefix=waymark-browser/ HEAD)")
    p.add_argument("--no-build", action="store_true", help="only install the app source")

    p = sub.add_parser("start", help="start the desktop app")
    p.add_argument("--app-dir")
    p.add_argument("--port", type=int)
    p.add_argument("--foreground", action="store_true", help="stay attached (Ctrl+C to quit)")
    p.add_argument("--timeout", type=float, default=120)
    p = sub.add_parser("stop", help="stop a task, or stop the app when no task ID is given")
    p.add_argument("id", nargs="?")
    p.add_argument("--close-tabs", action=argparse.BooleanOptionalAction, default=None)
    p = sub.add_parser("doctor", help="check Node.js, the app install and the connection")
    p.add_argument("--app-dir")

    p = sub.add_parser("demo", help="local demo: a scripted agent fills a mock QA ticket, you pause it and take over", epilog=examples(
        "waymark demo                 # needs a running Waymark (waymark start); fake data on a local page",
        "waymark demo --port 9590     # a Waymark started with --port 9590",
        "waymark demo --lang en       # English text (default: the system language)",
        "waymark demo --auto          # unattended check for CI: fill, pause, refused write, resume, ledger + snapshot SHA-256"))
    p.add_argument("--port", type=int, help="port of the running Waymark (default: --url, $WAYMARK_URL or 9510)")
    p.add_argument("--auto", action="store_true", help="run the hand-over without a person and exit 0 only if every check passes")
    p.add_argument("--lang", choices=["zh", "en"], help="language of the demo text and ticket content")

    sub.add_parser("status", help="show automation state, tabs and pending challenges")
    sub.add_parser("pause", help="pause all agent automation (the user takes the browser)")
    sub.add_parser("resume", help="let agents drive the browser again")
    p = sub.add_parser("tasks", help="list browser tasks")
    p.add_argument("--status")
    p.add_argument("--client")
    p.add_argument("--q")
    p.add_argument("--before")
    p.add_argument("--limit", type=int)
    p.add_argument("--needs-look", action="store_true")
    p = sub.add_parser("task", help="show one task and its audit timeline")
    p.add_argument("id")
    p = sub.add_parser("help-request", help="ask for human help, or check a previous request with --id")
    p.add_argument("reason", nargs="?")
    p.add_argument("--kind", choices=["login", "captcha", "approval", "other"], default="other")
    p.add_argument("--page", type=int)
    p.add_argument("--id")
    p.add_argument("--timeout", type=int)
    p = sub.add_parser("tabs", help="list tabs (also: tabs close PAGE, tabs activate PAGE)", epilog=examples(
        "waymark tabs                 # all tabs; [opened by ...] shows who opened each, (yours) marks your own",
        "waymark tabs --mine          # only tabs you (this agent and session) opened",
        "waymark tabs close 5         # same as: waymark close 5"))
    p.add_argument("action", nargs="?", default="list", choices=["list", "close", "activate"])
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("--mine", action="store_true", help="only the tabs this agent and session opened")
    p.add_argument("--errors", action="store_true", help="close tabs that failed navigation")
    p.add_argument("--task", choices=["mine"], help="restrict batch close to your task")
    p.add_argument("--idle-minutes", type=float)
    p.add_argument("--except-page", type=int)
    p.add_argument("--profile", metavar="NAME", help="only the tabs of this profile (see: waymark profiles)")
    p = sub.add_parser("open", help="open a URL in a new tab", epilog=examples(
        "waymark open https://www.xiaohongshu.com --profile xhs-a   # in profile xhs-a: its own cookies, storage and proxy"))
    p.add_argument("target", metavar="url")
    p.add_argument("--profile", metavar="NAME", help="open the tab in this profile (default when left out); see: waymark profiles")
    p.add_argument("--group-id", help="rejoin an existing task group")
    p.add_argument("--keep-on-error", action="store_true")
    p = sub.add_parser("goto", help="navigate a tab (PAGE left out: your current tab, or a new one)")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("target", metavar="url")
    p.add_argument("--profile", metavar="NAME", help="as this profile: your current tab if it is in it, else a new tab of it")
    sub.add_parser("profiles", help="list profiles (separate cookies, storage and proxy per account) and how each reaches the network")
    for name in ("back", "forward", "reload", "close"):
        p = sub.add_parser(name, help=f"{name} a tab" + (" (same as: tabs close PAGE)" if name == "close" else ""))
        p.add_argument("page", nargs=None if name == "close" else "?", type=page_arg)
    p = sub.add_parser("snapshot", help="list interactive elements with refs")
    p.add_argument("page", nargs="?", type=page_arg)
    p = sub.add_parser("read", help="read page text (or rendered HTML), in parts or filtered", epilog=examples(
        "waymark read 3                          # from the start, up to the read limit",
        "waymark read 3 --offset 30000           # the next part (a truncated read prints the offset to use)",
        "waymark read 3 --grep 'refund'          # matching lines only, as LINE: text",
        "waymark read 3 --grep '/total:\\s*\\d+/'  # a regular expression",
        "waymark read --grep refund              # PAGE left out: the tab you used last"))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("--html", action="store_true")
    p.add_argument("--limit", type=int, help="characters to return")
    p.add_argument("--offset", type=int, help="start this many characters in")
    p.add_argument("--grep", metavar="PATTERN", help="only lines containing PATTERN (case-insensitive), or /regex/flags")
    p = sub.add_parser("click", help="click an element ref from the last snapshot")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p = sub.add_parser("hover", help="hover an element ref")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p = sub.add_parser("drag", help="drag an element ref to another ref, to a point, or by --dx/--dy pixels (sliders, puzzle pieces)", epilog=examples(
        "waymark drag 3 e7 --to e9          # press on e7, let go over e9",
        "waymark drag 3 e7 --dx 182         # a slider: 182 px to the right",
        "waymark drag e7 --to 640,410       # a point in the viewport (CSS pixels, as in a screenshot at scale 1)",
        "Both ends must be on screen; the path is human-like (eased, a little past the target and back)."))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p.add_argument("--to", metavar="REF|X,Y", help="where to let go: a ref, or X,Y in viewport CSS pixels")
    p.add_argument("--dx", type=float, help="let go this many pixels right of the press (negative: left)")
    p.add_argument("--dy", type=float, help="let go this many pixels below the press (negative: above)")
    p = sub.add_parser("fill", help="fill inputs: REF=VALUE ... (or REF VALUE ...)", epilog=examples(
        "waymark fill 3 e4=Tom e5=tom@example.com",
        "waymark fill 3 e4 Tom e5 tom@example.com      # the older pair form still works",
        "waymark fill 3 'e9=a=b'                       # only the first = splits: the value is a=b",
        "waymark fill e4=Tom                            # PAGE left out: the tab you used last",
        "Refs come from `waymark snapshot PAGE`; selects take the option label, checkboxes true/false."))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("pairs", nargs="+", metavar="REF=VALUE")
    p = sub.add_parser("select", help="choose an option by its label in a select or combobox")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p.add_argument("option")
    p = sub.add_parser("type", help="type text with the keyboard provider, into REF or at the caret of the focused field (fails if none has focus)", epilog=examples(
        "waymark type 3 'hello world' --ref e4   # click e4, then type",
        "waymark type 3 ' and more'              # at the caret of the field that has focus",
        "waymark type --ref e4 --text-file msg.txt  # long text, quotes or several lines: from a file (- for stdin)"))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("text", nargs="?")
    p.add_argument("--ref")
    p.add_argument("--text-file", metavar="PATH", help="read the text from this file (- for stdin) instead of the argument")
    p = sub.add_parser("paste", help="paste text into an element through the clipboard provider")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("ref")
    p.add_argument("text", nargs="?")
    p.add_argument("--text-file", metavar="PATH", help="read the text from this file (- for stdin)")
    p = sub.add_parser("press", help="press a key, e.g. Enter or ControlOrMeta+A (Command on macOS)")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("key")
    p = sub.add_parser("scroll", help="scroll the page")
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("direction", nargs="?", help="up, down (default), left or right")
    p.add_argument("--amount", type=float, default=3)
    p = sub.add_parser("wait", help="wait for text, a CSS selector or a number of milliseconds")
    p.add_argument("page", nargs="?", type=page_arg)
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--text")
    group.add_argument("--selector")
    group.add_argument("--ms", type=int)
    p.add_argument("--timeout", type=int, default=10000)
    p = sub.add_parser("audit", help="show the action ledger")
    p.add_argument("--limit", type=int, default=30)
    p.add_argument("--failures", action="store_true")
    p.add_argument("--ambient", action="store_true", help="include ambient mouse moves")
    p.add_argument("--of", dest="of_agent", metavar="AGENT", help="only this agent's entries")
    p = sub.add_parser("trace", help="show one ledger event with its snapshot basis")
    p.add_argument("id")
    p = sub.add_parser("challenge", help="list or advance CAPTCHA challenge jobs")
    p.add_argument("action", nargs="?", default="list", choices=["list", "status", "ai_failed", "ai_resolved", "human_start", "cancel"])
    p.add_argument("id", nargs="?")
    p = sub.add_parser("activate", help="bring a tab to the front")
    p.add_argument("page", type=page_arg)
    p = sub.add_parser("screenshot", help="save a screenshot of a tab (PNG)", epilog=examples(
        "waymark screenshot 3                           # kept in Waymark's trace folder (on the app's machine); prints its path",
        "waymark screenshot 3 --out shot.png            # written here, also when the app runs on another machine",
        "waymark screenshot 3 --jpeg --max-width 1200 --out shot.jpg",
        "waymark screenshot 3 --out - > shot.png        # raw image bytes on stdout",
        "waymark screenshot 3 --base64                  # base64 text on stdout, for pipes that are not binary-safe"))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("-o", "--out", "--output", dest="output", help="write the image to this file here, or - for raw bytes on stdout")
    p.add_argument("--base64", action="store_true", help="print the image as base64 on stdout")
    p.add_argument("--max-width", type=int, help="at most this many pixels wide (captured smaller, e.g. 1200)")
    p.add_argument("--full", action="store_true", help="the whole page, not just the viewport")
    p.add_argument("--jpeg", action="store_true", help="JPEG instead of PNG (much smaller)")
    p = sub.add_parser("download", help="download a file (an http(s) URL or a link REF) into Waymark's downloads folder; --out also writes it here", epilog=examples(
        "waymark download 3 https://example.com/report.pdf --out .      # into this folder, under the server's file name",
        "waymark download 3 e12 --out report.pdf                        # the address of link e12, with the tab's cookies",
        "waymark download 3 /files/data.csv --out - > data.csv          # relative to the tab's page; raw bytes on stdout",
        "Limits: 50 MB and 60 s unless set lower (--max-bytes, --timeout) or changed by the owner (downloads in the settings file).",
        "Waymark never opens downloaded files. Unless the owner configured a scanner, files are not scanned for malware."))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("target", metavar="URL|REF")
    p.add_argument("-o", "--out", dest="output", help="also write the file here: a file name, a folder, or - for stdout")
    p.add_argument("--force", action="store_true", help="overwrite an existing file with --out")
    p.add_argument("--max-bytes", type=int, help="refuse files larger than this")
    p.add_argument("--timeout", type=float, help="seconds (max 300)")
    p = sub.add_parser("downloads", help="downloads Waymark saved: list, get ID --out FILE, delete ID", epilog=examples(
        "waymark downloads                        # newest first, with size, scan result and id",
        "waymark downloads get 20261130T020304-1a2b3c4d --out .",
        "waymark downloads delete 20261130T020304-1a2b3c4d"))
    p.add_argument("action", nargs="?", default="list", choices=["list", "get", "delete"])
    p.add_argument("id", nargs="?")
    p.add_argument("-o", "--out", dest="output", help="get: write the file here (a file name, a folder, or -)")
    p.add_argument("--force", action="store_true", help="overwrite an existing file with --out")
    p = sub.add_parser("eval", help="run a JavaScript expression in a page (only if the owner allowed page scripts)", epilog=examples(
        "waymark eval 3 'document.title'",
        "waymark eval 3 '(() => [...document.links].map(a => a.href))()'",
        "waymark eval 3 --file script.js             # or --file - to read stdin",
        'Off by default: the owner sets "browser": {"allowPageScripts": true} in the settings file (docs/page-scripts.md).'))
    p.add_argument("page", nargs="?", type=page_arg)
    p.add_argument("expression", nargs="?")
    p.add_argument("--file", help="read the expression from this file (- for stdin)")
    p.add_argument("--timeout", type=int, default=10000, help="milliseconds (max 30000)")
    sub.add_parser("whoami", help="show how Waymark identifies this CLI (agent, source, session)")
    p = sub.add_parser("name", help="name your session in the trace (optionally declare the agent)")
    p.add_argument("label")
    p.add_argument("--summary")
    p = sub.add_parser("agents", help="agents that used Waymark, with their sessions")
    p.add_argument("--days", type=int, default=30)
    p = sub.add_parser("sessions", help="agent sessions, newest first")
    p.add_argument("--days", type=int, default=30)
    p.add_argument("--of", dest="of_agent", metavar="AGENT", help="only this agent")
    p.add_argument("-q", "--query", help="search URLs, titles, errors")
    p = sub.add_parser("session", help="one session: its tabs and every step")
    p.add_argument("key", help="session key from `waymark sessions`")
    p.add_argument("--idle", action="store_true", help="include idle behaviour on its tabs")
    p = sub.add_parser("stats", help="statistics: work per agent, automation counts, token estimates, suggestions")
    p.add_argument("--days", type=int, default=7)
    p.add_argument("--of", dest="of_agent", metavar="AGENT", help="only this agent")
    p = sub.add_parser("insights", help="only the improvement suggestions")
    p.add_argument("--days", type=int, default=30)
    p = sub.add_parser("usage", help="report model tokens your session spent (shown next to the estimates)")
    p.add_argument("--input", type=int, default=0, help="input tokens")
    p.add_argument("--output", type=int, default=0, help="output tokens")
    p.add_argument("--cost", type=float, help="cost in USD")
    p.add_argument("--model")
    p.add_argument("--task")
    for name, kind in (("manager", "agents"), ("dashboard", "insights")):
        p = sub.add_parser(name, help=f"open the {'agent manager' if kind == 'agents' else 'insights dashboard'} window")
        p.set_defaults(window_kind=kind)
    p = sub.add_parser("prune", help="delete trace entries older than N days (dry run unless --yes)")
    p.add_argument("--days", type=int, required=True)
    p.add_argument("--yes", action="store_true", help="really delete")
    p = sub.add_parser("cookies", help="export or import cookies (carry logins over from Chrome or another browser)")
    p.add_argument("action", choices=["export", "import"])
    p.add_argument("file", nargs="?", help="export: write JSON here (default stdout); import: read a JSON cookie array from here")
    p.add_argument("--from-cdp", metavar="URL", help="import straight from another Chromium's DevTools endpoint, e.g. http://127.0.0.1:9222")
    p.add_argument("--domain", action="append", help="only cookies for this domain and its subdomains (repeatable)")
    p.add_argument("--profile", metavar="NAME", help="the cookies of this profile (default when left out)")
    p = sub.add_parser("auth", help="sign-in status per site, as each site sees it (never shows cookie values)", epilog=examples(
        "waymark auth                                   # sites with a recipe that have cookies, plus auth.sites from the settings file",
        "waymark auth github.com x.com",
        "waymark auth https://intranet.example.com/me   # no recipe: that page is fetched with and without cookies and compared",
        "waymark auth --offline --json                  # cookie metadata only; nothing is sent to any site",
        "waymark auth github.com --refresh              # ask again instead of reusing an answer from the last 60 s",
        "Recipes (how to probe a site) and verification: docs/auth-status.md."))
    p.add_argument("sites", nargs="*", metavar="SITE", help="a host (github.com) or an address (https://intranet.example.com/me)")
    p.add_argument("--offline", action="store_true", help="look at cookies only: no request to any site")
    p.add_argument("--refresh", action="store_true", help="ask the sites again instead of reusing answers from the last 60 s")
    p.add_argument("--account", action="store_true", help="also show the account name, where the site's recipe can read it")
    p.add_argument("--profile", metavar="NAME", help="check the sign-ins of this profile (default when left out)")
    neo_tools.add_commands(sub, page_arg, check_ref)
    sub.add_parser("tools", help="list MCP tools exposed by the app")
    p = sub.add_parser("call", help="call any MCP tool: JSON, @FILE, - (stdin) or key=value arguments", epilog=examples(
        "waymark call wait page=2 ms=6000                  # key=value, typed by the tool's schema (page and ms are numbers)",
        "waymark call act kind=fill fields.e4=Tom fields.e5=tom@example.com",
        "waymark call read page=2 grep==2026               # key==text: always text",
        "waymark call act kind=fill fields:='{\"e4\": \"Tom\"}'  # key:=json: a raw JSON value",
        "waymark call read @args.json                      # JSON from a file (UTF-8, or UTF-16 as Windows PowerShell writes it)",
        "waymark call read --args-file args.json           # the same; in PowerShell @name is splatting, so quote '@args.json' or use this",
        "Get-Content args.json | waymark call read -       # JSON from stdin",
        "waymark call read '{\"page\": 2}'                   # one JSON object, as before (POSIX shells)"))
    p.add_argument("tool")
    p.add_argument("arguments", nargs="*", metavar="ARGS", help="JSON, @FILE, - (stdin), or key=value / key:=json / key==text")
    p.add_argument("--args-file", metavar="PATH", help="read the arguments as JSON from this file (- for stdin); key=value arguments may follow")
    p = sub.add_parser("mcp", help="stdio MCP bridge for clients without HTTP support")
    p.add_argument("--autostart", action="store_true", help="start the app if it is not running")
    return parser


def run(args: argparse.Namespace) -> int:
    command, as_json = args.command, args.json
    if command == "setup":
        app.setup(args.dir, args.ref, args.no_build, args.archive)
        return 0
    if command == "start":
        return app.start(args.app_dir, args.port, args.foreground, args.timeout, args.url)
    if command == "stop" and not args.id:
        return app.stop()
    if command == "doctor":
        return app.doctor(args.app_dir, args.url)
    if command == "demo":
        from . import demo
        return demo.run(args.url, args.port, args.auto, args.lang)

    OUTPUT["ascii"] = wants_ascii(args)
    # Malformed input is reported before anything connects or waits (issue #6: a bad fill took 8 s to fail).
    fix_positionals(args)
    if command == "scroll":
        args.direction = args.direction or "down"
        if args.direction not in ("up", "down", "left", "right"):
            raise SystemExit(f"scroll: direction must be up, down, left or right, not {args.direction!r}")
    fields = parse_fields(args.pairs) if command == "fill" else None
    if command in ("click", "hover", "select", "paste", "drag") or (command == "type" and args.ref):
        check_ref(args.ref)
    drag = drag_arguments(args) if command == "drag" else None
    if command == "tabs":
        filter = {key: value for key, value in {"task": args.task, "error": args.errors or None, "idleMinutes": args.idle_minutes}.items() if value is not None}
        if (filter or args.except_page is not None) and (args.action != "close" or args.page is not None or not filter):
            raise SystemExit("A batch filter requires tabs close with no PAGE.")
        if args.action != "list" and args.page is None and not filter:
            raise SystemExit(f"tabs {args.action} needs a PAGE or a batch close filter")
    if command == "help-request" and bool(args.reason) == bool(args.id):
        raise SystemExit("help-request needs a reason or --id ID, not both")
    script = read_script(args) if command == "eval" else None
    if command == "download" and not REF.match(args.target) and not re.match(r"^(https?://|/)", args.target, re.I):
        raise SystemExit(f"download: {args.target!r} is neither an http(s) URL, a path on the tab's site (/...), nor a ref like e12")
    if command == "downloads" and args.action != "list" and not args.id:
        raise SystemExit(f"downloads {args.action} needs an ID from `waymark downloads`")
    if command == "screenshot" and args.base64 and args.output:
        raise SystemExit("screenshot: use either --out or --base64")
    if command in ("type", "paste") and args.text is not None and args.text_file:
        raise SystemExit(f"{command}: give the text or --text-file, not both")
    if command in ("type", "paste") and args.text_file:
        args.text = read_text(args.text_file)
    if command == "type" and args.text is None:
        raise SystemExit("type needs TEXT or --text-file PATH, e.g. waymark type 'hello' --ref e4")

    who = identity.detect(getattr(args, "agent", None), getattr(args, "session", None), getattr(args, "window", None))
    if command == "mcp":
        # The bridge speaks for the MCP client that spawned it: its clientInfo identifies it, unless --agent says otherwise.
        explicit = identity.detect(getattr(args, "agent", None), getattr(args, "session", None), getattr(args, "window", None), env={}, interactive=False)
        headers = explicit.headers() if explicit.agent or explicit.session or explicit.window else {}
        headers.pop("X-Waymark-Client", None)
        client = Client(args.url, headers=headers, stateless=False)
        def autostart() -> bool:
            # Keep startup and any child build tools off the JSON-RPC stdout stream.
            command = [sys.executable, "-m", "waymark_browser", "start", "--url", client.url]
            return subprocess.run(command, stdin=subprocess.DEVNULL, stdout=sys.stderr).returncode == 0

        return bridge.serve(client, on_down=autostart if args.autostart else None)
    headers = who.headers()
    headers.setdefault("X-Waymark-Session", f"terminal-{os.getppid()}")
    client = Client(args.url, headers=headers)
    if command in neo_tools.TOOLS:
        tool, arguments = neo_tools.request(command, args)
        emit(client.call(tool, arguments), True)
    elif command == "status":
        status = client.api("status")
        emit(status if as_json else show_status(status), as_json)
    elif command in ("pause", "resume"):
        result = client.api("control", {"paused": command == "pause"})
        emit(result if as_json else ("Automation paused; agents are refused until `waymark resume`." if result["paused"] else "Automation resumed."), as_json)
    elif command == "tasks":
        from urllib.parse import urlencode
        query = {key: value for key, value in vars(args).items() if key in {"status", "client", "q", "before", "limit"} and value is not None}
        if args.needs_look:
            query["needsLook"] = "true"
        result = client.api("tasks?" + urlencode(query))
        emit(result if as_json else "\n".join(f"{t['id']}  {t['status']:14}  {t['name']}" for t in result["tasks"]) or "No tasks.", as_json)
    elif command in ("task", "stop"):
        from urllib.parse import quote
        route = "tasks/" + quote(args.id, safe="")
        result = client.api(route) if command == "task" else client.api(route + "/stop", {} if args.close_tabs is None else {"closeTabs": args.close_tabs})
        emit(result, True)
    elif command == "help-request":
        if args.id:
            result = client.call("await_human_help", {"id": args.id, **({"timeoutMs": args.timeout} if args.timeout is not None else {})})
        else:
            result = client.call("request_human_help", {"kind": args.kind, "reason": args.reason, **({"page": args.page} if args.page is not None else {})})
        emit(result, True)
    elif command == "tabs":
        if args.action != "list":
            arguments = {"action": "close" if args.action == "close" else "active"}
            if filter:
                arguments["filter"] = filter
                if args.except_page is not None:
                    arguments["exceptPage"] = args.except_page
            else:
                arguments["page"] = args.page
            emit(client.call("tabs", arguments), True)
            return 0
        arguments = {"action": "list", "mine": True} if args.mine else {"action": "list"}
        if args.profile:
            arguments["profile"] = args.profile
        tabs = client.call("tabs", arguments)
        if isinstance(tabs, dict) and not as_json:
            emit(show_task_tabs(tabs), False)
        else:
            emit(tabs if as_json else show_tabs(tabs, who, mine_only=args.mine), as_json)
    elif command == "open":
        tab = client.call("tabs", {"action": "new", "url": args.target, **({"profile": args.profile} if args.profile else {}),
                                  **({"groupId": args.group_id} if args.group_id else {}), **({"keepOnError": True} if args.keep_on_error else {})})
        if isinstance(tab, dict) and tab.get("ok") is False:
            emit(tab if as_json else tab["error"], as_json)
            return exit_code(tab.get("code"))
        emit(tab if as_json else f"Opened tab {tab['id']}{' in profile ' + tab['profile'] if tab.get('profile') else ''}: {tab.get('title')}\n{tab.get('url')}", as_json)
    elif command == "goto":
        emit(client.call("navigate", with_page(args, {"action": "url", "url": args.target, **({"profile": args.profile} if args.profile else {})})), True)
    elif command == "profiles":
        result = client.call("profiles", {})
        emit(result if as_json else show_profiles(result.get("profiles") or []), as_json)
    elif command in ("back", "forward", "reload"):
        emit(client.call("navigate", with_page(args, {"action": command})), True)
    elif command == "close":
        emit(client.call("tabs", {"action": "close", "page": args.page}), True)
    elif command == "snapshot":
        snap = client.call("snapshot", with_page(args, {}))
        emit(snap if as_json else snap["text"], as_json)
    elif command == "read":
        arguments = with_page(args, {"format": "html" if args.html else "text"})
        for key in ("limit", "offset", "grep"):
            if getattr(args, key) is not None:
                arguments[key] = getattr(args, key)
        page = client.call("read", arguments)
        emit(page if as_json else show_read(page, args), as_json)
    elif command in ("click", "hover"):
        emit(client.call("act", with_page(args, {"kind": command, "ref": args.ref})), True)
    elif command == "drag":
        emit(client.call("act", with_page(args, drag)), True)
    elif command == "fill":
        emit(client.call("act", with_page(args, {"kind": "fill", "fields": fields})), True)
    elif command == "select":
        emit(client.call("act", with_page(args, {"kind": "select", "ref": args.ref, "value": args.option})), True)
    elif command == "type":
        arguments = with_page(args, {"kind": "type", "value": args.text})
        if args.ref:
            arguments["ref"] = args.ref
        emit(client.call("act", arguments), True)
    elif command == "paste":
        arguments = with_page(args, {"kind": "paste", "ref": args.ref})
        if args.text is not None:
            arguments["value"] = args.text  # without text: whatever the clipboard provider holds
        emit(client.call("act", arguments), True)
    elif command == "press":
        emit(client.call("act", with_page(args, {"kind": "press", "key": args.key})), True)
    elif command == "scroll":
        emit(client.call("act", with_page(args, {"kind": "scroll", "direction": args.direction, "amount": args.amount})), True)
    elif command == "wait":
        kind, value = ("text", args.text) if args.text is not None else ("selector", args.selector) if args.selector is not None else ("time", args.ms)
        result = client.call("wait", with_page(args, {"for": kind, "value": value, "timeout": args.timeout}))
        emit(result, True)
        return 0 if result.get("matched") else 1
    elif command == "audit":
        query = f"audit/events?limit={args.limit}&ambient={1 if args.ambient else 0}" + ("&status=failure" if args.failures else "")
        if args.of_agent:
            query += f"&agent={args.of_agent}"
        events = client.api(query)
        emit(events if as_json else show_audit(events), as_json)
    elif command == "trace":
        emit(client.call("audit", {"action": "get", "id": args.id}), True)
    elif command == "challenge":
        arguments = {"action": args.action}
        if args.id:
            arguments["id"] = args.id
        emit(client.call("challenge", arguments), True)
    elif command == "activate":
        emit(client.call("tabs", {"action": "active", "page": args.page}), True)
    elif command == "screenshot":
        # The bytes travel back over HTTP (inline), so --out and stdout work when the app runs on another machine.
        inline = bool(args.output) or args.base64
        arguments = with_page(args, {"fullPage": args.full, "format": "jpeg" if args.jpeg else "png", "inline": inline})
        if args.max_width:
            arguments["maxWidth"] = args.max_width
        shot = client.call("screenshot", arguments)
        if args.base64 or args.output == "-":
            data = shot.pop("base64")
            if args.base64:
                sys.stdout.write(data + "\n")
            else:
                import base64
                sys.stdout.flush()
                sys.stdout.buffer.write(base64.b64decode(data))
                sys.stdout.buffer.flush()
            print(describe_shot(shot), file=sys.stderr)
            return 0
        if args.output:
            import base64
            with open(args.output, "wb") as handle:
                handle.write(base64.b64decode(shot.pop("base64")))
            shot["savedTo"] = args.output
        emit(shot if as_json else describe_shot(shot), as_json)
    elif command == "download":
        arguments = {"action": "fetch", **with_page(args, {}), ("ref" if REF.match(args.target) else "url"): args.target}
        if args.max_bytes:
            arguments["maxBytes"] = args.max_bytes
        if args.timeout:
            arguments["timeoutMs"] = int(args.timeout * 1000)
        record = client.call("download", arguments)
        saved = save_download(client, record, args.output, args.force) if args.output and record.get("status") == "saved" else None
        if saved == "stdout":
            print(describe_download(record, saved), file=sys.stderr)  # stdout carries the file itself
        else:
            emit(record if as_json else describe_download(record, saved), as_json)
        return 0 if record.get("status") == "saved" else 1
    elif command == "downloads":
        if args.action == "list":
            records = client.call("download", {"action": "list"})
            emit(records if as_json else show_downloads(records), as_json)
        elif args.action == "delete":
            emit(client.call("download", {"action": "delete", "id": args.id}), True)
        else:
            record = next((item for item in client.call("download", {"action": "list"}) if item["id"] == args.id), None)
            if record is None:
                raise WaymarkError(f"Unknown download {args.id}")
            if record.get("status") != "saved":
                raise WaymarkError(f"Download {args.id} is quarantined: {record.get('note')}")
            saved = save_download(client, record, args.output or ".", args.force)
            if saved == "stdout":
                print(describe_download(record, saved), file=sys.stderr)
            else:
                emit({**record, "savedTo": saved} if as_json else describe_download(record, saved), as_json)
    elif command == "eval":
        emit(client.call("evaluate", with_page(args, {"expression": script, "timeoutMs": args.timeout})), True)
    elif command == "whoami":
        server_view = client.call("whoami")
        local = {"agent": who.agent, "source": who.source, "session": who.session, "window": who.window}
        result = {"waymark": server_view, "cli": local}
        emit(result if as_json else f"agent    {server_view.get('label')} ({server_view.get('agent')}, identified by {server_view.get('identifiedBy')})\n"
             f"session  {server_view.get('session') or '-'}{' / ' + server_view['sessionLabel'] if server_view.get('sessionLabel') else ''}\n"
             f"window   {server_view.get('window') or '-'}" + (f"\nhint     {server_view['hint']}" if server_view.get("hint") else ""), as_json)
    elif command == "name":
        arguments = {"name": args.label}
        if args.summary:
            arguments["summary"] = args.summary
        emit(client.call("name_session", arguments), True)
    elif command in ("agents", "sessions"):
        query = f"agents?days={args.days}"
        if command == "sessions" and args.query:
            from urllib.parse import quote
            query += "&q=" + quote(args.query)
        tree = client.api(query)
        if as_json:
            emit(tree if command == "agents" else [s for a in tree["agents"] if not args.of_agent or a["agent"] == args.of_agent for s in a["sessions"]], True)
        else:
            emit(show_agents(tree) if command == "agents" else show_sessions(tree, args.of_agent), False)
    elif command == "session":
        from urllib.parse import quote
        detail = client.api(f"sessions/{quote(args.key, safe='')}" + ("?idle=1" if args.idle else ""))
        emit(detail if as_json else show_session(detail), as_json)
    elif command in ("stats", "insights"):
        query = f"insights?days={args.days}"
        if command == "stats" and args.of_agent:
            query += f"&agent={args.of_agent}"
        report = client.api(query)
        if as_json:
            emit(report if command == "stats" else report["recommendations"], True)
        else:
            emit(show_stats(report, suggestions_only=command == "insights"), False)
    elif command == "usage":
        arguments = {"inputTokens": args.input, "outputTokens": args.output}
        for key, value in (("costUsd", args.cost), ("model", args.model), ("task", args.task)):
            if value is not None:
                arguments[key] = value
        emit(client.call("report_usage", arguments), True)
    elif command in ("manager", "dashboard"):
        result = client.api("windows", {"kind": args.window_kind})
        if not result.get("opened"):
            import webbrowser
            webbrowser.open(result["url"])
        emit(result if as_json else f"Opened {result['url']}", as_json)
    elif command == "prune":
        result = client.api("audit/prune", {"days": args.days, "dryRun": not args.yes})
        if as_json:
            emit(result, True)
        else:
            verb = "Would remove" if result["dryRun"] else "Removed"
            emit(f"{verb} {result['removed']} entries older than {result['cutoff'][:10]}, {result['snapshotsRemoved']} snapshots and {result['screenshotsRemoved']} screenshots; {result['kept']} entries kept."
                 + ("\nRun again with --yes to delete." if result["dryRun"] else ""), False)
    elif command == "cookies":
        arguments: dict = {"action": args.action}
        if args.domain:
            arguments["domains"] = args.domain
        if args.profile:
            arguments["profile"] = args.profile
        if args.action == "export":
            result = client.call("cookies", arguments)
            if args.file:
                with open(args.file, "w", encoding="utf-8") as handle:
                    json.dump(result["cookies"], handle, ensure_ascii=False, indent=2)
                emit(result if as_json else f"Exported {result['count']} cookies to {args.file}", as_json)
            else:
                emit(result["cookies"], True)
        else:
            if args.from_cdp:
                arguments["fromCdp"] = args.from_cdp
            elif args.file:
                with open(args.file, encoding="utf-8") as handle:
                    data = json.load(handle)
                arguments["cookies"] = data.get("cookies", data) if isinstance(data, dict) else data
            else:
                raise SystemExit("cookies import needs a JSON file or --from-cdp URL")
            result = client.call("cookies", arguments)
            emit(result if as_json else f"Imported {result['imported']} cookies for {', '.join(result['domains']) or 'no domains'}", as_json)
    elif command == "auth":
        arguments = {}
        if args.sites:
            arguments["sites"] = args.sites
        if args.offline:
            arguments["mode"] = "cookies"
        if args.refresh:
            arguments["refresh"] = True
        if args.account:
            arguments["account"] = True
        if args.profile:
            arguments["profile"] = args.profile
        result = client.call("auth_status", arguments)
        emit(result if as_json else show_auth(result), as_json)
    elif command == "tools":
        tools = client.tools()
        emit(tools if as_json else "\n".join(f"{tool['name']:<14} {tool.get('description', '')}" for tool in tools), as_json)
    elif command == "call":
        tokens = (["-" if args.args_file == "-" else "@" + args.args_file] if args.args_file else []) + list(args.arguments)
        arguments = parse_call_args(tokens, args.tool, client.tools)
        emit(client.call(args.tool, arguments), True)
    return 0


def main(argv: list[str] | None = None) -> int:
    # Before parsing: argparse errors echo the arguments, which may hold non-ASCII text.
    setup_streams()
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help()
        return 0
    if args.command == "mcp":
        # MCP over stdio is UTF-8 by spec, whatever PYTHONIOENCODING says.
        for stream in (sys.stdin, sys.stdout):
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
    try:
        return run(args)
    except WaymarkError as error:
        # Exit codes by error code (client.EXIT_CODES): 2 usage, 4 paused, 5 tab closed or unknown, 6 stale ref, 7 connection lost.
        print(f"waymark: {error}", file=sys.stderr)
        hint = error.data.get("hint") if isinstance(error.data, dict) else None
        if hint:
            print(f"hint: {hint}", file=sys.stderr)
        return exit_code(error.code)
    except KeyboardInterrupt:
        return 130
