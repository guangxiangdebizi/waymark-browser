"""Which Waymark each client talks to (issue #49): a read-only comparison of the CLI's target with the endpoint an
MCP client is registered with.

The CLI picks its instance from --url, $WAYMARK_URL or the default port; an MCP client keeps whatever URL it was
registered with. After an update the two can address different processes (an old build on one port, the new one on
another), and version sync between the CLI and its own target cannot show that. This module compares the two by what
each instance reports on GET /health (build: version and app folder; instance: process id and start time), never by
the URL text alone. It reads nothing else: no client configuration files, no tabs, no settings. It stops, restarts
and re-registers nothing.
"""
from __future__ import annotations

import http.client
import ipaddress
import json
import urllib.parse
from typing import Callable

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
                     f"(Claude Code: claude mcp remove waymark, then claude mcp add --transport http waymark {mcp_url(cli_url)}), then restart that client")
    if mcp_info and cli_info:
        steps.append(f"- stop the instance you no longer use only after its tabs are done: check with waymark --url {target} status "
                     f"(or --url {cli_url}), then quit it from its window. Pinned profiles and open tabs stay as they are until you do")
    return steps


def _local_health(target: str) -> dict | None:
    # Never follow redirects or consult a proxy when checking a local registration.
    parts = urllib.parse.urlsplit(target)
    cls = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    connection = cls(parts.hostname, parts.port, timeout=5)
    try:
        connection.request("GET", "/health")
        reply = connection.getresponse()
        if reply.status != 200:
            return None
        raw = reply.read(65537)
        if len(raw) > 65536:
            return None
        info = json.loads(raw)
        return info if isinstance(info, dict) and info.get("ok") else None
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def endpoint_rows(cli_url: str, cli_info: dict | None, endpoint: str,
                  probe: Callable[[str], dict | None] | None = None) -> tuple[list[Row], list[str]]:
    """Compare an explicitly supplied local MCP endpoint with the CLI's target, reading only GET /health on it."""
    try:
        parts = urllib.parse.urlsplit(endpoint)
        host = parts.hostname
        if (parts.scheme not in {"http", "https"} or not host or parts.username is not None or
                parts.query or parts.fragment or parts.path.rstrip("/") not in {"", "/mcp"} or parts.port == 0 or
                any(ord(c) < 33 for c in endpoint)):
            raise ValueError
        if host != "localhost" and not is_loopback(endpoint):
            return [("MCP endpoint", "Endpoint is not on this machine. Use a local HTTP(S) endpoint.", False)], []
        if host != "localhost" and not ipaddress.ip_address(host).is_loopback:
            raise ValueError
    except ValueError:
        return [("MCP endpoint", "Endpoint is not an http(s) URL for local Waymark, e.g. http://127.0.0.1:9510/mcp, without credentials, query or fragment.", False)], []
    target = base_url(endpoint)
    read = probe or _local_health
    row, steps = compare(cli_url, cli_info, endpoint, read(target))
    return [row], steps
