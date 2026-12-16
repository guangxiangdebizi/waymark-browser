"""Minimal MCP client for the Waymark app, using only the standard library.

The app serves stateless Streamable HTTP MCP at ``/mcp`` and a small JSON cockpit
API under ``/api``. Responses to MCP POSTs may be plain JSON or an SSE stream.
"""
from __future__ import annotations

import http.client
import json
import os
import ipaddress
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterable

from . import __version__

DEFAULT_URL = "http://127.0.0.1:9510"
PROTOCOL_VERSION = "2025-03-26"
END_MARKER = "\n[END_UNTRUSTED_PAGE_CONTENT"


def is_loopback(url: str) -> bool:
    host = (urllib.parse.urlsplit(url).hostname or "").strip("[]").lower()
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# The app normally runs on this machine. A system proxy (Windows Internet settings, HTTP_PROXY) must not carry calls to
# 127.0.0.1: Windows' "<local>" bypass only covers dotless names, so loopback calls went through the proxy, slowly, and
# failed with "connection refused" whenever the proxy was off.
DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class WaymarkError(RuntimeError):
    """Raised for connection problems and tool errors reported by the app.

    ``code`` is the app's error code (PAGE_CLOSED, STALE_REF, ...) when it gave one, and ``data`` the rest of the
    error object (a hint, the tabs to use instead, an example of the right call).
    """

    def __init__(self, message: str, code: str | None = None, data: dict | None = None):
        super().__init__(message)
        self.code = code
        self.data = data or {}


# Process exit code for each error code; src/errors.ts has the same table (a test keeps the two in step).
EXIT_CODES = {
    "USAGE": 2, "PAGE_REQUIRED": 2, "AMBIGUOUS_PAGE": 2, "AMBIGUOUS_TARGET": 2, "PAGE_SCRIPTS_OFF": 2, "UPLOAD_PATH_DENIED": 4,
    "PAUSED": 4, "HUMAN_TAKEOVER": 4, "TASK_STOPPED": 4, "TAB_OWNED_BY_OTHER_TASK": 4,
    "PAGE_CLOSED": 5, "PAGE_UNKNOWN": 5,
    "STALE_REF": 6, "TARGET_NOT_FOUND": 6,
    "CONNECTION_LOST": 7, "BROWSER_DEGRADED": 7, "BROWSER_RESUMING": 7, "ENGINE_BUSY": 7, "UNSUPPORTED": 1,
    "TIMEOUT": 1, "NAVIGATION_FAILED": 1,
}


def exit_code(code: str | None) -> int:
    """1 for a failure without a known code; 3 is kept for expectations a step did not meet."""
    return EXIT_CODES.get(code or "", 1)


class NotRunningError(WaymarkError):
    pass


def read_until(response, deadline: float) -> bytes:
    """Read a whole response body, giving up (TimeoutError) once the deadline passes."""
    sock = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
    chunks = []
    while not response.isclosed():   # http.client closes the response once the whole body is in
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("deadline passed while reading the response")
        if sock is not None:
            try:
                sock.settimeout(remaining)
            except OSError:   # the connection is already gone; read1 reports what is left
                sock = None
        chunk = response.read1(65536)
        if not chunk:
            break
        chunks.append(chunk)
    return b"".join(chunks)


def base_url(url: str | None = None) -> str:
    value = url or os.environ.get("WAYMARK_URL") or DEFAULT_URL
    value = value.rstrip("/")
    return value[: -len("/mcp")] if value.endswith("/mcp") else value


# An event stream ends its lines with CR, LF or CRLF and nothing else. str.splitlines() also breaks at U+2028, U+2029
# and U+0085, which page text carries and JSON leaves unescaped (and at \v, \f and \x1c-\x1e): a data: line was cut
# in two, its JSON failed to parse, and the call ended in "No response to tools/call" although the app had answered.
SSE_LINE_BREAK = re.compile(r"\r\n|\r|\n")


def parse_messages(body: str, content_type: str) -> list[dict]:
    """Return JSON-RPC messages from a JSON or text/event-stream response body."""
    if not body.strip():
        return []
    if "text/event-stream" not in content_type:
        data = json.loads(body)
        return data if isinstance(data, list) else [data]
    messages, chunk = [], []
    for line in SSE_LINE_BREAK.split(body) + [""]:
        if line.startswith("data:"):
            # Only one space after the colon belongs to the syntax; lstrip() would also eat U+2028 and the like.
            value = line[5:]
            chunk.append(value[1:] if value.startswith(" ") else value)
        elif not line and chunk:
            try:
                # strict=False: a control character a server left unescaped inside a string does not drop the message.
                messages.append(json.loads("\n".join(chunk), strict=False))
            except json.JSONDecodeError:
                pass
            chunk = []
    return messages


def unwrap(result: dict) -> Any:
    """Decode a tool result: strip the untrusted-content envelope and parse its JSON body."""
    texts = [item.get("text", "") for item in result.get("content", []) if item.get("type") == "text"]
    text = texts[0] if texts else ""
    start, end = text.find("\n"), text.rfind(END_MARKER)
    body = text[start + 1:end] if text.startswith("[UNTRUSTED_PAGE_CONTENT") and 0 <= start < end else text
    try:
        value = json.loads(body)
    except json.JSONDecodeError:
        value = body
    if result.get("isError"):
        if isinstance(value, dict):
            raise WaymarkError(str(value.get("error")), code=value.get("code"), data=value)
        raise WaymarkError(str(value))
    return value


class Client:
    def __init__(self, url: str | None = None, timeout: float = 120.0, headers: dict | None = None, stateless: bool = True,
                 client_name: str = "waymark-cli"):
        self.url = base_url(url)
        # clientInfo.name sent in initialize. With a session (stateless=False) the app attributes every call to it.
        self.client_name = client_name
        self.timeout = timeout
        self._initialized = False
        self._next_id = 1
        # Identity headers (see identity.py) go on every request, so the ledger knows which agent ran each command.
        self.headers = dict(headers or {})
        # One CLI command is one short exchange: ask the app not to open an MCP session for it. The stdio bridge
        # instead keeps the session the app hands out, so the real client's clientInfo identifies its calls.
        self.stateless = stateless
        self.session_id: str | None = None

    # ----- transport -----
    def _open(self, request: urllib.request.Request):
        local = is_loopback(self.url)
        opener = DIRECT if local else urllib.request.build_opener()
        timeout = max(self.timeout, 4.0) if sys.platform == "win32" and local else self.timeout
        return opener.open(request, timeout=timeout)

    def _request(self, method: str, path: str, body: Any = None, headers: dict | None = None) -> tuple[int, str, str]:
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.url + path, data=data, method=method)
        if body is not None:
            request.add_header("Content-Type", "application/json")
        for key, value in {**self.headers, **(headers or {})}.items():
            request.add_header(key, value)
        # self.timeout bounds the whole call. urlopen's timeout alone applies to each socket operation, so a response
        # that kept trickling in could hold a call (and the thread making it) for hours.
        deadline = time.monotonic() + self.timeout
        try:
            with self._open(request) as response:
                session = response.headers.get("Mcp-Session-Id")
                if session and not self.stateless:
                    self.session_id = session
                data = read_until(response, deadline)
                if response.status >= 300:
                    raise http_error(response.status, data)
                return response.status, response.headers.get("Content-Type", ""), data.decode("utf-8")
        except urllib.error.HTTPError as error:
            with error:
                raise http_error(error.code, error.read()) from None
        except (urllib.error.URLError, ConnectionError, http.client.HTTPException, TimeoutError, socket.timeout) as error:
            if isinstance(error, (TimeoutError, socket.timeout)) or isinstance(getattr(error, "reason", None), (TimeoutError, socket.timeout)):
                raise WaymarkError(f"No complete answer from Waymark within {self.timeout:g} s ({path}).", code="TIMEOUT",
                                   data={"timeout": self.timeout}) from None
            raise NotRunningError(f"Waymark is not reachable at {self.url} ({getattr(error, 'reason', error)}). Start it with `waymark start`.") from None

    def post_rpc(self, message: dict) -> list[dict]:
        """Send one JSON-RPC message to /mcp and return the messages in the response."""
        headers = {"Accept": "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL_VERSION}
        if self.stateless:
            headers["X-Waymark-Stateless"] = "1"
        elif self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        status, content_type, body = self._request("POST", "/mcp", message, headers)
        return [] if status == 202 else parse_messages(body, content_type)

    def rpc(self, method: str, params: dict | None = None) -> Any:
        message_id = self._next_id
        self._next_id += 1
        replies = self.post_rpc({"jsonrpc": "2.0", "id": message_id, "method": method, "params": params or {}})
        reply = next((item for item in replies if item.get("id") == message_id), None)
        if reply is None:
            raise WaymarkError(f"No response to {method}")
        if "error" in reply:
            raise WaymarkError(reply["error"].get("message", str(reply["error"])))
        return reply.get("result")

    def initialize(self) -> dict:
        result = self.rpc("initialize", {
            "protocolVersion": PROTOCOL_VERSION, "capabilities": {},
            "clientInfo": {"name": self.client_name, "version": __version__},
        })
        self.post_rpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
        self._initialized = True
        return result

    # ----- MCP tools -----
    def call(self, tool: str, arguments: dict | None = None) -> Any:
        if not self._initialized and not self.stateless:
            self.initialize()
        return unwrap(self.rpc("tools/call", {"name": tool, "arguments": arguments or {}}))

    def end_session(self) -> None:
        """Close the MCP session the app handed out (stateful clients only). Best effort: the app also expires it."""
        if self.stateless or not self.session_id:
            return
        try:
            self._request("DELETE", "/mcp", headers={"Mcp-Session-Id": self.session_id, "MCP-Protocol-Version": PROTOCOL_VERSION})
        except WaymarkError:
            pass
        self.session_id = None
        self._initialized = False

    def tools(self) -> list[dict]:
        if not self._initialized and not self.stateless:
            self.initialize()
        return self.rpc("tools/list").get("tools", [])

    def read(self, page: Any = None, *, url: str | None = None, profile: str | None = None, requested_url: str | None = None,
             limit: int | None = None, offset: int | None = None, format: str = "text", if_none_match: str | None = None) -> dict:
        """Read a page with its typed outcome (content, challenge, unavailable, login_wall, identity_mismatch, media_only,
        empty, network) and the cadence plan for the next read. With url, the address is opened first."""
        arguments: dict[str, Any] = {"format": format}
        for key, value in (("page", page), ("url", url), ("profile", profile), ("requestedUrl", requested_url),
                           ("limit", limit), ("offset", offset), ("ifNoneMatch", if_none_match)):
            if value is not None:
                arguments[key] = value
        return self.call("read", arguments)

    # ----- cockpit API -----
    def api(self, path: str, body: Any = None) -> Any:
        status, _, text = self._request("GET" if body is None else "POST", "/api/" + path.lstrip("/"), body)
        return json.loads(text) if text else None

    def probe_health(self) -> dict[str, Any] | None:
        try:
            _, _, text = self._request("GET", "/health")
            data = json.loads(text)
            return data if isinstance(data, dict) and data.get("ok") else None
        except (WaymarkError, json.JSONDecodeError):
            return None

    def health(self) -> bool:
        return bool(self.probe_health())


def http_error(code: int, body: bytes) -> WaymarkError:
    text = body.decode("utf-8", "replace")
    try:
        message = json.loads(text).get("error") or text
    except (json.JSONDecodeError, AttributeError):
        message = text
    return WaymarkError(f"HTTP {code}: {message}")


def compact(values: Iterable[str], width: int) -> str:
    text = " ".join(values)
    return text if len(text) <= width else text[: width - 1] + "…"
