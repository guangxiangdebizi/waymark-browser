"""Extra CLI subcommand handlers split from cli.py to respect size limits."""
from __future__ import annotations

import json
from typing import Any, Callable
from urllib.parse import quote

from .cli_format import show_auth, show_session
from .commands.backup_cmd import run_backup_cmd
from .commands.cookies_cmd import run_cookies_cmd
from .commands.plugins_cmd import run_plugin_cmd
from .commands.claims_cmd import run_claims_cmd
from .commands.confirm_cmd import run_confirm_cmd
from .commands.requests_cmd import run_requests_cmd
from .commands.sync_cmd import run_sync_cmd
from .commands.tokens_cmd import run_tokens_cmd
from .commands.traces_cmd import run_traces_cmd
from .ext_commands import show_agents, show_sessions, show_stats


def run_extra(command: str, args: Any, client: Any, who: Any, as_json: bool, emit: Callable[[Any, bool], None], parse_call_args: Any) -> bool:
    """Dispatch diagnostic, auth, cookies, tools, and call subcommands; return True if handled."""
    if command == "whoami":
        server_view = client.call("whoami")
        local = {"agent": who.agent, "source": who.source, "session": who.session, "window": who.window}
        result = {"waymark": server_view, "cli": local}
        emit(result if as_json else f"agent    {server_view.get('label')} ({server_view.get('agent')}, identified by {server_view.get('identifiedBy')})\n"
             f"session  {server_view.get('session') or '-'}{' / ' + server_view['sessionLabel'] if server_view.get('sessionLabel') else ''}\n"
             f"window   {server_view.get('window') or '-'}" + (f"\nhint     {server_view['hint']}" if server_view.get("hint") and who.source != "tty" else ""), as_json)
    elif command == "name":
        arguments = {"name": args.label}
        if args.summary:
            arguments["summary"] = args.summary
        emit(client.call("name_session", arguments), True)
    elif command in ("agents", "sessions"):
        query = f"agents?days={args.days}"
        if command == "sessions" and args.query:
            query += "&q=" + quote(args.query)
        tree = client.api(query)
        if as_json:
            emit(tree if command == "agents" else [s for a in tree["agents"] if not args.of_agent or a["agent"] == args.of_agent for s in a["sessions"]], True)
        else:
            emit(show_agents(tree) if command == "agents" else show_sessions(tree, args.of_agent), False)
    elif command == "session":
        detail = client.api(f"sessions/{quote(args.key, safe='')}" + ("?idle=1" if args.idle else ""))
        emit(detail if as_json else show_session(detail), as_json)
    elif command == "stats" and args.format:
        emit(client.call("stats", {"days": args.days, "format": args.format, **({"agent": args.of_agent} if args.of_agent else {})}), True)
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
        run_cookies_cmd(client, args, as_json, emit)
    elif command == "plugin":
        run_plugin_cmd(client, args, as_json, emit)
    elif command == "traces":
        run_traces_cmd(client, args, as_json, emit)
    elif command == "claims":
        run_claims_cmd(client, args, as_json, emit)
    elif command == "confirm":
        run_confirm_cmd(client, args, as_json, emit)
    elif command == "requests":
        run_requests_cmd(client, args, as_json, emit)
    elif command == "tokens":
        run_tokens_cmd(client, args, as_json, emit)
    elif command == "sync":
        run_sync_cmd(client, args, as_json, emit)
    elif command in ("backup", "restore"):
        code = run_backup_cmd(client, args, emit)
        if code:
            raise SystemExit(code)
    elif command == "ui":
        arguments = {"action": args.action}
        for attr, key in (("preset", "preset"), ("toolbar", "toolbarActions"), ("focus_policy", "focusPolicy"), ("thumbnails", "thumbnailPolicy")):
            if getattr(args, attr, None) is not None:
                arguments[key] = getattr(args, attr)
        if args.action == "get" and len(arguments) > 1:
            arguments["action"] = "update"
        if "focusPolicy" in arguments:
            # Who owns the keyboard is the person's to say, so the ui_config tool refuses it; the settings route takes it.
            if arguments.pop("action") != "update":
                raise SystemExit("--focus-policy changes a setting; use it with `waymark ui` or `waymark ui update`")
            emit(client.api("ui-config", arguments), True)
        else:
            emit(client.call("ui_config", arguments), True)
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
    else:
        return False
    return True

