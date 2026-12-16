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

from . import __version__, app, bridge, identity, neo_tools, trace_commands
from .cli_input import read_text
from .client import Client, WaymarkError, exit_code
from .ext_commands import METRIC_LABELS, add_ext_parsers, fmt_duration, fmt_time, run_batch_cmd, run_profiles_cmd, run_scripts_cmd, show_agents, show_sessions, show_stats
from .ext_commands import show_session as _show_session
from .profile_output import show_profiles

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



from .cli_format import (
    AUTH_STATES, FILL_EXAMPLE, POINT, REF,
    auth_expires, auth_how, check_ref, collapse_started, describe_download,
    describe_restore, describe_shot, drag_arguments, examples, is_mine, number,
    opened_by, parse_fields, read_script, save_download, show_audit, show_auth,
    show_downloads, show_read, show_session, show_status, show_tabs, show_task_tabs, tab_error,
)
from .cli_extra import run_extra
from .cli_parsers import build_parser as _build_parser


def build_parser() -> argparse.ArgumentParser:
    return _build_parser(page_arg)


def run(args: argparse.Namespace) -> int:
    from . import routing
    if args.command == "rollout":
        emit(routing.status(args), True)
        return 0
    routing.apply(args)
    command, as_json = args.command, args.json
    if command == "setup":
        app.setup(args.dir, args.ref, args.no_build, args.archive)
        return 0
    if command == "start":
        return app.start(args.app_dir, args.port, args.foreground, args.timeout, args.url)
    if command == "stop" and not args.id:
        return app.stop()
    if command == "doctor":
        return app.doctor(args.app_dir, args.url, args.mcp_endpoint)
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
    if command in ("click", "hover"):
        if args.ref:
            check_ref(args.ref)
        elif not getattr(args, "selector", None) and not getattr(args, "text", None):
            raise SystemExit(f"{command} needs a REF or --selector / --text")
    elif command in ("select", "paste", "drag") or (command == "type" and args.ref):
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
    client = Client(args.url, headers=who.cli_headers())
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
        nav_args = {"action": "url", "url": args.target}
        if args.profile: nav_args["profile"] = args.profile
        if getattr(args, "reuse_tab", False): nav_args["reuseTab"] = True
        if getattr(args, "ready_when", None): nav_args["readyWhen"] = args.ready_when
        emit(client.call("navigate", with_page(args, nav_args)), True)
    elif command == "passwords":
        patch = {key: value == "on" for key, value in (("enabled", args.enabled), ("autoSave", args.auto_save)) if value}
        client.headers["X-Waymark-Local-Settings"] = "1"
        emit(client.api("login-settings", patch or None), True)
    elif command == "profiles":
        run_profiles_cmd(client, args, as_json, emit)
    elif command == "batch": return run_batch_cmd(client, args, emit)
    elif command == "scripts": return run_scripts_cmd(client, args, emit)
    elif command in ("back", "forward", "reload"):
        emit(client.call("navigate", with_page(args, {"action": command})), True)
    elif command == "close":
        emit(client.call("tabs", {"action": "close", "page": args.page}), True)
    elif command == "snapshot":
        snap = client.call("snapshot", with_page(args, {"since": args.since} if getattr(args, "since", None) else {}))
        emit(snap if as_json else ("unchanged" if snap.get("unchanged") else snap["text"]), as_json)
    elif command == "read":
        arguments = with_page(args, {"format": "html" if args.html else "text"})
        for k, m in (("limit", "limit"), ("offset", "offset"), ("grep", "grep"), ("if_none_match", "ifNoneMatch"), ("open_url", "url"), ("profile", "profile"), ("ready_when", "readyWhen"), ("requested_url", "requestedUrl")):
            if getattr(args, k, None) is not None: arguments[m] = getattr(args, k)
        if getattr(args, "reuse_tab", False): arguments["reuseTab"] = True
        page = client.call("read", arguments)
        emit(page if as_json else show_read(page, args), as_json)
    elif command in ("click", "hover"):
        payload = {"kind": command, **({"ref": args.ref} if args.ref else {})}
        for k in ("selector", "text", "frame", "nth"):
            if getattr(args, k, None) is not None:
                payload[k] = getattr(args, k)
        emit(client.call("act", with_page(args, payload)), True)
    elif command == "drag":
        emit(client.call("act", with_page(args, drag)), True)
    elif command == "fill":
        arguments = with_page(args, {"kind": "fill", "fields": fields})
        if getattr(args, "speed", None):
            arguments["speed"] = args.speed
        emit(client.call("act", arguments), True)
    elif command == "select":
        emit(client.call("act", with_page(args, {"kind": "select", "ref": args.ref, "value": args.option})), True)
    elif command == "type":
        arguments = with_page(args, {"kind": "type", "value": args.text})
        if args.ref:
            arguments["ref"] = args.ref
        if getattr(args, "speed", None):
            arguments["speed"] = args.speed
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
        limit = {"maxChars": args.max_chars} if args.max_chars is not None else {}
        emit(client.call("evaluate", with_page(args, {"expression": script, "timeoutMs": args.timeout, **limit})), True)
    else:
        run_extra(command, args, client, who, as_json, emit, parse_call_args)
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
