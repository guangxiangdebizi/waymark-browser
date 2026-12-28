"""Formatting, download, and argument validation helpers for Waymark CLI."""
from __future__ import annotations

from .ext_commands import show_session as _show_session

import argparse
import errno
import json
import os
import re
import sys
import tempfile
from pathlib import Path
from typing import Any, Iterable

from .cli_input import read_text
from .client import Client, WaymarkError
from .ext_commands import fmt_time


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
    return read_text(args.file) if args.file else args.expression


def write_output(target: str, parts: Iterable[bytes], *, replace: bool = True) -> None:
    """Publish only a complete file, without clobbering a concurrent save unless allowed."""
    path = Path(target)
    if replace:
        # Follow a chosen symlink as a normal write would. Pipes and devices cannot be replaced.
        path = path.resolve()
        if path.exists() and not path.is_file():
            with path.open("wb") as stream:
                stream.writelines(parts)
            return
        if path.exists() and not os.access(path, os.W_OK):
            raise PermissionError(errno.EACCES, os.strerror(errno.EACCES), target)

    handle, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.writelines(parts)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            if os.name == "posix" and path.exists():
                os.chmod(temporary, path.stat().st_mode & 0o777)
            os.replace(temporary, path)
        elif os.name == "nt":
            os.rename(temporary, path)  # On Windows rename refuses an existing destination.
        else:
            os.link(temporary, path)  # POSIX rename would overwrite the other writer.
    except FileExistsError:
        raise WaymarkError(f"{target} already exists; pass --force to overwrite it") from None
    finally:
        Path(temporary).unlink(missing_ok=True)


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
    os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    write_output(target, parts, replace=force)
    return target


def emit_saved(client: Client, reply: dict, args: argparse.Namespace, emit, as_json: bool) -> int:
    """`read --out` and `eval --out`: the whole text went to a file of Waymark's; bring it here."""
    record = reply.get("file")
    if not record or not record.get("path"):
        raise WaymarkError((record or {}).get("note") or f"Waymark saved no file ({reply.get('outcome') or 'no reason given'}); nothing was written")
    saved = save_download(client, record, args.output, args.force)
    text = f"Saved {record['bytes']} bytes of {reply.get('url')} (sha256 {record['sha256'][:16]}..., id {record['id']})" + (f"\n  written here: {saved}" if saved != "stdout" else "")
    if saved == "stdout":
        print(text, file=sys.stderr)
    else:
        emit({**reply, "savedTo": saved} if as_json else text, as_json)
    return 0


# Files a page saves are listed from their first byte on, so a record can be one that has no file yet, or never will.
UNFINISHED = {"running": "Still arriving", "not_saved": "Not saved"}
DOWNLOAD_WORDS = {"saved": "", "running": "ARRIVING ", "not_saved": "NOT SAVED "}


def describe_download(record: dict, saved: str | None) -> str:
    if record.get("status") in UNFINISHED:
        return f"{UNFINISHED[record['status']]}: {record['name']} ({record['bytes']} bytes so far)  id {record['id']}" + (f"\n  {record['note']}" if record.get("note") else "")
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
    return "\n".join(f"{item['id']}  {item['bytes']:>10}  {item['scan']:<11} {DOWNLOAD_WORDS.get(item.get('status'), 'QUARANTINED ')}{'[program] ' if item.get('executable') else ''}{item['name']}" for item in records)


def describe_shot(shot: dict) -> str:
    size = f"{shot['width']}x{shot['height']}, " if shot.get("width") else ""
    where = shot.get("savedTo") or shot.get("path") or "stdout"
    return f"Saved {where} ({size}{shot.get('bytes')} bytes)" + (f"\nnote: {shot['note']}" if shot.get("note") else "")


def dialog_notes(page: dict) -> str:
    """Alerts, questions and files the page came up with since the last result; a result names each of them once (issue #161)."""
    notes = "".join(f"\n[dialog: {item.get('type')} {json.dumps(item.get('message', ''), ensure_ascii=False)} was {item.get('answer')}{' by the user' if item.get('by') == 'user' else ''}]" for item in page.get("dialogs") or [])
    notes += "".join(f"\n[file: {item.get('name')} {str(item.get('status')).replace('_', ' ')}{', ' + str(item['path']) if item.get('path') else ''}{': ' + item['note'] if item.get('note') else ''}; id {item.get('id')}]" for item in page.get("downloads") or [])
    if page.get("fileWindow"):
        notes += f"\n[file window: {page['fileWindow'].get('answered')}; {page['fileWindow'].get('note')}]"
    return notes + (f"\n[dialog: and {page['dialogsDropped']} earlier; see `waymark audit`]" if page.get("dialogsDropped") else "")


def show_snapshot(snap: dict) -> str:
    return ("unchanged" if snap.get("unchanged") else snap["text"]) + dialog_notes(snap)


def show_read(page: dict, args: argparse.Namespace) -> str:
    if page.get("unchanged"):
        return f"unchanged (hash={page.get('hash', '')})" + dialog_notes(page)
    text = page["text"]
    if page.get("matches") is not None and not text:
        plain = not re.match(r"/.+/[a-z]*$", args.grep or "", re.S) and re.search(r"\||\.[*+]|\\[dwsb]|\[.+\]", args.grep or "")
        hint = f" It was looked for as it is written; for a regular expression: --grep-re {args.grep!r}" if plain else ""
        if os.environ.get("MSYSTEM") and (args.grep or "").startswith("/") and getattr(args, "grep_re", None) is None:
            hint = " Git Bash changes what begins with a slash before a program sees it; --grep-re PATTERN, without the slashes, arrives as it is."
        return f"No lines match {args.grep!r}.{hint}" + dialog_notes(page)
    if page.get("truncated"):
        hint = f"waymark read {str(args.page) + ' ' if args.page is not None else ''}--offset {page['nextOffset']}" + (f" --grep {args.grep!r}" if args.grep else "") + (" --html" if args.html else "")
        total = page.get("totalLength", page.get("sourceLength") if not args.grep else "the matching")
        text += f"\n[truncated: {page.get('nextOffset')} of {total} characters shown so far; continue with `{hint}`]"
    if page.get("whole") is False:
        text += f"\n[not all of it: {page.get('note') or 'stopped by ' + str(page.get('stopped'))}]"
    if page.get("idle"):
        text += f"\n[note: idle behaviour left this page at {page['idle'].get('url')} ({page['idle'].get('restored')})]"
    outcome = page.get("outcome")
    if outcome and outcome != "content":
        kind = f" ({page['challengeKind']})" if page.get("challengeKind") else ""
        reason = (page.get("evidence") or {}).get("reason")
        text += f"\n[outcome: {outcome}{kind}" + (f": {reason}" if reason else "") + "]"
    return text + dialog_notes(page)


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


def show_session(detail: dict) -> str:
    return _show_session(detail, show_audit)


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


def point_arguments(args: argparse.Namespace) -> dict:
    """The exact point of `waymark click` and `waymark hover`: --offset in the target, or --at in the viewport."""
    arguments: dict = {}
    for key in ("offset", "at"):
        text = getattr(args, key, None)
        if text is None:
            continue
        point = POINT.match(text)
        if not point:
            raise SystemExit(f"{args.command}: --{key} {text!r} is not a point X,Y in CSS pixels, e.g. --{key} 40,12")
        arguments[key] = {"x": number(float(point.group(1))), "y": number(float(point.group(2)))}
    if "at" in arguments and (args.ref or args.selector or args.text or "offset" in arguments):
        raise SystemExit(f"{args.command}: --at takes no target; for a point inside an element use --offset")
    return arguments


def scroll_arguments(args: argparse.Namespace) -> dict:
    """act arguments for `waymark scroll`: exact --dx/--dy pixels, otherwise a direction and an amount."""
    arguments: dict = {"kind": "scroll"}
    if args.dx is None and args.dy is None:
        arguments.update(direction=args.direction, amount=args.amount)
    for key in ("dx", "dy"):
        if getattr(args, key) is not None:
            arguments[key] = number(getattr(args, key))
    for key in ("ref", "selector"):
        if getattr(args, key) is not None:
            arguments[key] = getattr(args, key)
    return arguments


# src/core/tableExport.ts writes these.
TABLE_FORMATS = ("xlsx", "csv", "json", "md")


def examples(*lines: str) -> str:
    return "examples:\n" + "\n".join(f"  {line}" for line in lines)


