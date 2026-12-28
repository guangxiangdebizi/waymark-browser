"""Which Waymark each client talks to (issue #49): a read-only comparison of the CLI's target with the endpoint an
MCP client is registered with.

The CLI picks its instance from --url, $WAYMARK_URL or the default port; an MCP client keeps whatever URL it was
registered with. After an update the two can address different processes (an old build on one port, the new one on
another), and version sync between the CLI and its own target cannot show that. This module compares the two by what
each instance reports on GET /health (build: version and app folder; instance: process id and start time), never by
the URL text alone. It reads nothing else of an instance, no tabs and no settings, and it stops, restarts and
re-registers nothing. registrations.py finds the clients' addresses by itself.
"""
from __future__ import annotations

import ipaddress
import os
import urllib.parse
from pathlib import Path
from typing import Callable

from . import instances, registrations
from .client import base_url, is_loopback

Row = tuple  # (name, value, ok)


def mcp_url(base: str) -> str:
    return base.rstrip("/") + "/mcp"


def _listener(url: str) -> tuple[str, int]:
    """The listener an URL reaches: every loopback name (127.0.0.1, localhost, ::1) is this machine, so there only the
    port tells two apart."""
    parts = urllib.parse.urlsplit(url)
    host = "loopback" if is_loopback(url) else (parts.hostname or "")
    return (host, parts.port or (443 if parts.scheme == "https" else 80))


def _describe(url: str, info: dict | None) -> str:
    if not info:
        return f"nothing at {url}"
    build = f"v{info['version']}" if info.get("version") else "unknown version"
    details = [f"pid {info['pid']}" if info.get("pid") else "", str(info["appDir"]) if info.get("appDir") else ""]
    detail = ", ".join(item for item in details if item)
    return f"{build} at {url}" + (f" ({detail})" if detail else "")


def same_instance(cli_url: str, cli_info: dict, mcp_url_: str, mcp_info: dict) -> bool:
    """Both answers come from one process: same pid and start time when both report them, else the same listener."""
    if cli_info.get("pid") and cli_info.get("startedAt") and mcp_info.get("pid") and mcp_info.get("startedAt"):
        return (cli_info["pid"], cli_info["startedAt"]) == (mcp_info["pid"], mcp_info["startedAt"])
    return _listener(cli_url) == _listener(mcp_url_)


def compare(cli_url: str, cli_info: dict | None, endpoint: str, mcp_info: dict | None) -> tuple[Row, list[str]]:
    """The doctor row for the MCP endpoint and, when the clients diverge, safe steps to align them (nothing is run)."""
    target = base_url(endpoint)
    if mcp_info and cli_info and same_instance(cli_url, cli_info, target, mcp_info):
        return ("MCP endpoint", f"same instance as the CLI ({_describe(target, mcp_info)})", True), []
    if not mcp_info:
        value = f"{mcp_url(target)} does not answer: an MCP client registered there reaches no Waymark"
    elif not cli_info:
        value = f"{_describe(mcp_url(target), mcp_info)} answers, but the CLI's target {cli_url} does not"
    else:
        value = (f"diverged: the MCP endpoint is {_describe(mcp_url(target), mcp_info)}; the CLI targets {_describe(cli_url, cli_info)}. "
                 "They are separate instances with their own profiles, tabs and settings")
    return ("MCP endpoint", value, False), alignment_steps(cli_url, cli_info, target, mcp_info)


def alignment_steps(cli_url: str, cli_info: dict | None, target: str, mcp_info: dict | None) -> list[str]:
    steps = ["Nothing was stopped, restarted or re-registered. Pick one instance for both clients:"]
    if mcp_info:
        steps.append(f"- keep the MCP client's instance: run CLI commands with --url {target} (or set WAYMARK_URL={target})")
    if cli_info:
        steps.append(f"- or move the MCP client to the CLI's instance: change its registration to {mcp_url(cli_url)} "
                     f"(Claude Code: claude mcp remove waymark, then claude mcp add --transport http waymark \"{mcp_url(cli_url)}?profile=extended\"), then restart that client")
    if mcp_info and cli_info:
        steps.append(f"- stop the instance you no longer use only after its tabs are done: check with waymark --url {target} status "
                     f"(or --url {cli_url}), then quit it from its window. Pinned profiles and open tabs stay as they are until you do")
    return steps


def _other_parameters(query: str) -> bool:
    """Anything but what a client may say about itself in its address (docs/provenance.md, docs/tool-profiles.md)."""
    return any(item.partition("=")[0] not in {"agent", "session", "window", "profile"} for item in query.split("&") if query)


def endpoint_rows(cli_url: str, cli_info: dict | None, endpoint: str,
                  probe: Callable[[str], dict | None] | None = None) -> tuple[list[Row], list[str]]:
    """Compare an explicitly supplied local MCP endpoint with the CLI's target, reading only GET /health on it."""
    try:
        parts = urllib.parse.urlsplit(endpoint)
        host = parts.hostname
        if (parts.scheme not in {"http", "https"} or not host or parts.username is not None or
                _other_parameters(parts.query) or parts.fragment or parts.path.rstrip("/") not in {"", "/mcp"} or parts.port == 0 or
                any(ord(c) < 33 for c in endpoint)):
            raise ValueError
        if host != "localhost" and not is_loopback(endpoint):
            return [("MCP endpoint", "Endpoint is not on this machine. Use a local HTTP(S) endpoint.", False)], []
        if host != "localhost" and not ipaddress.ip_address(host).is_loopback:
            raise ValueError
    except ValueError:
        return [("MCP endpoint", "Endpoint is not an http(s) URL for local Waymark, e.g. http://127.0.0.1:9510/mcp, without credentials, fragment or a query other than agent, session, window and profile.", False)], []
    # The query says how the client uses the endpoint (?profile=extended, ?agent=NAME), not which Waymark it is.
    endpoint = urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, "", ""))
    target = base_url(endpoint)
    read = probe or instances.health
    row, steps = compare(cli_url, cli_info, endpoint, read(target))
    return [row], steps


def _dead_row(port: int, items: list[registrations.Registration], cli_port: int | None, answers: dict[int, dict], recorded: set[int]) -> tuple[str, bool, list[str]]:
    """What to say about an address where nobody answers: (value, is it fine, steps)."""
    where = f"http://127.0.0.1:{port}/mcp"
    others = ", ".join(f"v{info.get('version', '?')} at {number}" for number, info in answers.items())
    if all(item.starts for item in items):
        return f"nothing at {where} now; the client starts a Waymark there itself", True, []
    if not answers and (port == cli_port or port in recorded):
        return f"{where}: this Waymark is not running now", True, []
    listed = [f"No Waymark answers at {where}, so these clients reach none:", *registrations.places(items)]
    if answers:
        target = cli_port if cli_port in answers else next(iter(answers)) if len(answers) == 1 else None
        again = f" Or start the one at {port} again." if port in recorded else ""
        choice = "" if target else f", with one of {', '.join(map(str, answers))} as PORT"
        return f"no Waymark answers at {where}. Running here: {others}", False, \
            [*listed, f"To register them at a Waymark that runs{choice} (a copy of each file is kept):", f"  {registrations.command(target, port)}", f"Then restart these clients.{again}"]
    return f"no Waymark answers at {where}, and none of this computer was set up there", False, \
        [*listed, f"Start Waymark, then register them at its port (a copy of each file is kept): {registrations.command(None, port)}"]


def _live_steps(cli_url: str, cli_info: dict | None, port: int, items: list[registrations.Registration]) -> list[str]:
    steps = [f"These clients use the Waymark at {port}, not the one the CLI uses. If that is what you want, leave it:", *registrations.places(items)]
    cli_port = registrations.local_port(cli_url)
    if cli_info and cli_port:
        steps.append(f"To move them to the CLI's (a copy of each file is kept): {registrations.command(cli_port, port)}")
    return [*steps, f"Or run CLI commands with --url http://127.0.0.1:{port}. Nothing was stopped, restarted or re-registered."]


def registration_rows(cli_url: str, cli_info: dict | None, found: registrations.Found, home: Path,
                      probe: Callable[[str], dict | None] | None = None) -> tuple[list[Row], list[str]]:
    """One doctor row per address the clients of this computer are registered at, and for each that is not the CLI's
    Waymark the files it stands in and the command that repairs it. Nothing is changed."""
    recorded = set(instances.recorded(home))
    groups = registrations.by_port(found.registrations)
    answers = instances.answering({*recorded, *groups, instances.DEFAULT_PORT}, probe or instances.health)
    rows: list[Row] = []
    steps: list[str] = []
    for port, items in groups.items():
        info = answers.get(port)
        if info:
            (_, value, ok), _ = compare(cli_url, cli_info, items[0].endpoint, info)
            more = [] if ok else _live_steps(cli_url, cli_info, port, items)
        else:
            value, ok, more = _dead_row(port, items, registrations.local_port(cli_url), answers, recorded)
        rows.append((f"MCP at {port}", f"{registrations.users(items)}: {value}", ok))
        steps += more
    rows += [("MCP client", f"{client}: {path} names Waymark and is not valid, so it was not checked", False) for client, path in found.unreadable]
    return rows, steps


def notice(url: str, find: Callable[[], registrations.Found] = registrations.find) -> list[str]:
    """What to say when a Waymark has started at `url`: clients whose address reaches nobody, and the command for that."""
    port = registrations.local_port(url)
    if not port or os.getenv("WAYMARK_HOME"):  # a home of its own is not this user's setup
        return []
    groups = {number: [item for item in items if not item.starts] for number, items in registrations.by_port(find().registrations).items() if number != port}
    dead = {number: items for number, items in groups.items() if items and number not in instances.answering(groups)}
    if not dead:
        return []
    return [*(f"Note: {registrations.users(items)} registered at http://127.0.0.1:{number}/mcp, where no Waymark answers." for number, items in dead.items()),
            f"To register at this Waymark instead (a copy of each file is kept): {registrations.command(port)}"]
