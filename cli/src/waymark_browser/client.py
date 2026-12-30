"""Minimal MCP client for the Waymark app, using only the standard library.

The app serves stateless Streamable HTTP MCP at ``/mcp`` and a small JSON cockpit
API under ``/api``. Responses to MCP POSTs may be plain JSON or an SSE stream.
"""
from __future__ import annotations

import html
import http.client
import json
import os
import ipaddress
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Iterable

from . import __version__, access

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

    def __init__(self, message: str, code: str | int | None = None, data: dict | None = None):
        super().__init__(message)
        self.code = code
        self.data = data or {}


class UsageError(WaymarkError, ValueError):
    """The command or the call was written in a way that cannot work."""

    def __init__(self, message: str):
        super().__init__(message, code="USAGE")


# Process exit code for each error code; src/errors.ts has the same table (a test keeps the two in step).
EXIT_CODES = {
    "USAGE": 2, "PAGE_REQUIRED": 2, "AMBIGUOUS_PAGE": 2, "AMBIGUOUS_TARGET": 2, "PAGE_SCRIPTS_OFF": 2, "RESULT_TOO_LARGE": 2, "UPLOAD_PATH_DENIED": 4,
    "ACCESS_DENIED": 4, "TOKEN_REQUIRED": 4, "TOKEN_INVALID": 4, "TOKEN_REVOKED": 4, "TOKEN_EXPIRED": 4, "PROFILE_BUSY": 4, "PROFILE_DIR_CHANGED": 4,
    "PROFILE_SYNC_LOCKED": 4, "SYNC_NEEDS_PERSON": 4,
    "PAUSED": 4, "HUMAN_TAKEOVER": 4, "TASK_STOPPED": 4, "TAB_OWNED_BY_OTHER_TASK": 4, "EXIT_IN_USE": 4, "CLAIMED_BY_OTHER_TASK": 4,
    "LOOP_DETECTED": 4, "ACTION_DENIED": 4, "CONFIRM_DENIED": 4, "CONFIRM_TIMEOUT": 4, "CONFIRM_UNAVAILABLE": 4, "USER_ABORTED": 4,
    "PAGE_CLOSED": 5, "PAGE_UNKNOWN": 5,
    "STALE_REF": 6, "TARGET_NOT_FOUND": 6, "SNAPSHOT_STALE": 6, "LAYOUT_CHANGED": 6, "TARGET_DRIFT": 6, "CONFLICT": 6, "UNEXPECTED_DIALOG": 6, "CONTROL_CHANGED": 6, "CHANGED_BY_OTHER_TASK": 6, "SITE_ONE_PAGE": 6, "SYNC_CONFLICT": 6,
    "CONNECTION_LOST": 7, "BROWSER_DEGRADED": 7, "BROWSER_RESUMING": 7, "EGRESS_DEGRADED": 7, "SITE_PACED": 7, "ENGINE_BUSY": 7, "HOST_STARVED": 7, "SYNC_OFFLINE": 7, "UNSUPPORTED": 1, "SECRET_STORE_UNAVAILABLE": 1,
    "TIMEOUT": 1, "NAVIGATION_FAILED": 1, "NO_CHANNEL": 1,
}


def exit_code(code: str | int | None) -> int:
    """1 for a failure without a known code; 3 is kept for expectations a step did not meet."""
    return EXIT_CODES.get(code or "", 1)


class NotRunningError(WaymarkError):
    """No answer from a Waymark at this address."""


class AnswerLostError(NotRunningError):
    """The connection ended after the request had been sent, or while it was: it may have run, so nothing repeats it."""


def interruptible(work: Callable[[], Any]) -> Any:
    """Do `work`, which waits for a socket, so that Ctrl+C ends it. Windows does not interrupt such a wait: a command, and
    what it had begun in the app, went on until the answer came."""
    if sys.platform != "win32" or threading.current_thread() is not threading.main_thread():
        return work()
    ended: list[tuple[Any, BaseException | None]] = []

    def run() -> None:
        try:
            ended.append((work(), None))
        except BaseException as error:  # for whoever waits below
            ended.append((None, error))

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    while thread.is_alive():
        thread.join(0.2)
    value, error = ended[0]
    if error:
        raise error
    return value


# What a connection that was up ends in. The others (refused, no such host) come before anything is sent.
SENT_FAILURES = (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, http.client.HTTPException)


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
    # read1() accepts an early EOF even when Content-Length promised more. Never return a partial file or RPC.
    if response.length:
        raise http.client.HTTPException(f"response ended with {response.length} bytes missing")
    return b"".join(chunks)


# What the app gives a call that says nothing about its time, and how much longer a client waits than a call may take:
# with 120 s for both, the client left a moment before the answer that says how far the call had got.
APP_SECONDS, MARGIN_SECONDS = 120.0, 30.0
USUAL_TIMEOUT = APP_SECONDS + MARGIN_SECONDS
# The arguments in which a tool call says how long it wants to work, as in src/mcp/pipeline.ts, and what a scroll takes.
TIME_ARGUMENTS = ("timeoutMs", "timeout", "ms", "budgetMs", "readinessMs", "deadlineMs")
SCROLL_MS = 4_000


def asked_seconds(message: Any) -> float:
    """How long the tool call in this message may take by its own arguments; 0 when it says nothing."""
    params = message.get("params") if isinstance(message, dict) and message.get("method") == "tools/call" else None
    arguments = params.get("arguments") if isinstance(params, dict) else None
    if not isinstance(arguments, dict):
        return 0.0
    nested = [value.get("timeoutMs") for value in (arguments.get("readyWhen"), arguments.get("expect")) if isinstance(value, dict)]
    timed = arguments.get("value") if arguments.get("for") == "time" else None
    asked = [value for value in [*(arguments.get(key) for key in TIME_ARGUMENTS), *nested, timed] if isinstance(value, (int, float)) and not isinstance(value, bool)]
    if params.get("name") == "read" and isinstance(arguments.get("scrolls"), int):
        asked.append(arguments["scrolls"] * SCROLL_MS)
    # Like the server, convert an absolute Unix time to the remaining milliseconds for this call.
    deadline = arguments.get("deadlineAt")
    if isinstance(deadline, (int, float)) and not isinstance(deadline, bool):
        asked.append(deadline - int(time.time() * 1000))
    longest = max(asked, default=0)
    # A socket takes no longer wait than a C int of milliseconds.
    return min(longest / 1000 + MARGIN_SECONDS, 2_000_000.0) if longest > 0 else 0.0


def base_url(url: str | None = None) -> str:
    given = (url or os.environ.get("WAYMARK_URL") or DEFAULT_URL).strip()
    # The console shows the address with what a client asks for in it (?profile=extended), and people pass it on whole.
    value = re.split(r"[?#]", given, maxsplit=1)[0]
    # 9510 and 127.0.0.1:9510 leave out what is always the same. urllib called them "not reachable", and agents went on
    # to start a Waymark that was running.
    value = f"127.0.0.1:{value}" if re.fullmatch(r"\d{1,5}", value) else value
    value = (value if "://" in value else f"http://{value}").rstrip("/")
    value = value[: -len("/mcp")] if value.endswith("/mcp") else value
    try:
        parts = urllib.parse.urlsplit(value)
        known = parts.scheme in ("http", "https") and parts.hostname and parts.port != 0  # .port refuses what is no port
    except ValueError:
        known = False
    if not known:
        raise UsageError(f"{given!r} is not the address of a Waymark. Write it like {DEFAULT_URL}.")
    return value


def address_profile(url: str | None = None) -> str | None:
    """The tool profile that an MCP address names (docs/tool-profiles.md)."""
    query = urllib.parse.urlsplit(url or os.environ.get("WAYMARK_URL") or "").query
    return urllib.parse.parse_qs(query).get("profile", [None])[0]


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
    def __init__(self, url: str | None = None, timeout: float = USUAL_TIMEOUT, headers: dict | None = None, stateless: bool = True,
                 client_name: str = "waymark-cli", token: str | None = None):
        self.url = base_url(url)
        # Sent only after this address has proved that it made the token. Without one given, the token of this computer's
        # Waymark is looked up when it asks for one, so a Waymark that needs none sees the requests it always saw.
        self._token = token or os.environ.get("WAYMARK_TOKEN") or None
        self._authorized = False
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
        self.on_taken: Callable[[], None] | None = None  # called when an answer begins: the app has the request

    # ----- transport -----
    def _open(self, request: urllib.request.Request):
        local = is_loopback(self.url)
        opener = DIRECT if local else urllib.request.build_opener()
        timeout = max(self.timeout, 4.0) if sys.platform == "win32" and local else self.timeout
        return opener.open(request, timeout=timeout)

    def _request(self, method: str, path: str, body: Any = None, headers: dict | None = None, raw: bool = False) -> tuple[int, str, Any]:
        if self._token and not self._authorized and not path.startswith("/health"):
            self._authorize(self._token)
        try:
            return self._send(method, path, body, headers, raw)
        except WaymarkError as error:
            # Refused before anything read the request, so sending it again repeats nothing.
            token = access.master_token(self.url) if error.code == "TOKEN_REQUIRED" and not self._authorized and is_loopback(self.url) else None
            if not token:
                raise
            self._authorize(token)
            return self._send(method, path, body, headers, raw)

    def _authorize(self, token: str) -> None:
        if not access.is_issuer(token, self.url, lambda path: self._send("GET", path)[2]):
            raise WaymarkError(f"The program at {self.url} is not the Waymark that made this token, so the token was not sent. "
                               "Check --url and WAYMARK_TOKEN.", code="TOKEN_INVALID")
        self._token, self._authorized = token, True

    def _send(self, method: str, path: str, body: Any = None, headers: dict | None = None, raw: bool = False) -> tuple[int, str, Any]:
        data = None if body is None else json.dumps(body).encode()
        request = urllib.request.Request(self.url + path, data=data, method=method)
        if body is not None:
            request.add_header("Content-Type", "application/json")
        for key, value in {**self.headers, **(headers or {})}.items():
            request.add_header(key, value)
        if self._authorized:
            request.add_header("Authorization", f"Bearer {self._token}")
        # self.timeout bounds the whole call. urlopen's timeout alone applies to each socket operation, so a response
        # that kept trickling in could hold a call (and the thread making it) for hours.
        deadline = time.monotonic() + self.timeout

        def exchange() -> tuple[int, str, Any]:
            try:
                response = self._open(request)
            except urllib.error.HTTPError as error:
                # urllib raises for an error status. Its body still has the same deadline and can end early too.
                with error:
                    raise http_error(error.code, read_until(error.fp, deadline)) from None
            if self.on_taken:
                self.on_taken()
            with response:
                session = response.headers.get("Mcp-Session-Id")
                if session and not self.stateless:
                    self.session_id = session
                data = read_until(response, deadline)
                if response.status >= 300:
                    raise http_error(response.status, data)
                return response.status, response.headers.get("Content-Type", ""), data if raw else data.decode("utf-8")

        try:
            return interruptible(exchange)
        except (urllib.error.URLError, ConnectionError, http.client.HTTPException, TimeoutError, socket.timeout) as error:
            if isinstance(error, (TimeoutError, socket.timeout)) or isinstance(getattr(error, "reason", None), (TimeoutError, socket.timeout)):
                effect = "" if method == "GET" else " The command may have run, or still be running: check before you repeat it."
                raise WaymarkError(f"No complete answer from Waymark within {self.timeout:g} s ({path}).{effect}", code="TIMEOUT",
                                   data={"timeout": self.timeout, "mayHaveTakenEffect": method != "GET"}) from None
            raise self._unreachable(method, getattr(error, "reason", error)) from None

    def _unreachable(self, method: str, reason: object) -> NotRunningError:
        if not isinstance(reason, SENT_FAILURES):
            return NotRunningError(f"Waymark is not reachable at {self.url} ({reason}). Start it with `waymark start`.")
        effect = "" if method == "GET" else " The command may or may not have run, so it was not sent again: check before you repeat it."
        return AnswerLostError(f"The connection to {self.url} ended before Waymark answered{self._idle_note()} ({reason or type(reason).__name__}).{effect} "
                               "The next call opens a new connection; if it fails too, start Waymark with `waymark start`.",
                               code="CONNECTION_LOST", data={"mayHaveTakenEffect": method != "GET"})

    def _idle_note(self) -> str:
        return ""

    def post_rpc(self, message: dict) -> list[dict]:
        """Send one JSON-RPC message to /mcp and return the messages in the response."""
        headers = {"Accept": "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL_VERSION}
        if self.stateless:
            headers["X-Waymark-Stateless"] = "1"
        elif self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        # A call that asks for more time than usual gets it. A shorter limit is the caller's own word and stays.
        usual = self.timeout
        self.timeout = max(usual, asked_seconds(message)) if usual >= APP_SECONDS else usual
        try:
            status, content_type, body = self._request("POST", "/mcp", message, headers)
            replies = [] if status == 202 else parse_messages(body, content_type)
        except (UnicodeDecodeError, json.JSONDecodeError):
            raise self._unreachable("POST", http.client.HTTPException("invalid MCP reply")) from None
        finally:
            self.timeout = usual
        if isinstance(message, dict) and "method" in message and "id" in message:
            # A complete HTTP body may contain only progress or a late answer to another call. The stdio
            # caller needs an answer with its own id even then, and the command must not be sent again.
            replies = [item for item in replies if isinstance(item, dict) and
                       ("method" in item or (item.get("id") == message["id"] and
                        ("result" in item or isinstance(item.get("error"), dict))))]
            if not any("method" not in item for item in replies):
                raise self._unreachable("POST", http.client.HTTPException("missing MCP reply"))
        return replies

    def rpc(self, method: str, params: dict | None = None) -> Any:
        message_id = self._next_id
        self._next_id += 1
        replies = self.post_rpc({"jsonrpc": "2.0", "id": message_id, "method": method, "params": params or {}})
        reply = next((item for item in replies if "method" not in item and item.get("id") == message_id), None)
        if reply is None:
            raise WaymarkError(f"No response to {method}")
        if "error" in reply:
            raise rpc_error(reply["error"])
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
        empty, network, download) and the cadence plan for the next read. With url, the address is opened first."""
        arguments: dict[str, Any] = {"format": format}
        for key, value in (("page", page), ("url", url), ("profile", profile), ("requestedUrl", requested_url),
                           ("limit", limit), ("offset", offset), ("ifNoneMatch", if_none_match)):
            if value is not None:
                arguments[key] = value
        return self.call("read", arguments)

    # ----- cockpit API -----
    def api(self, path: str, body: Any = None, method: str | None = None) -> Any:
        method = method or ("GET" if body is None else "POST")
        # Waymark up to 0.42.0 refuses a write that does not say it is JSON, and without a body nothing says so.
        status, _, text = self._request(method, "/api/" + path.lstrip("/"), {} if body is None and method != "GET" else body)
        try:
            return json.loads(text) if text else None
        except ValueError:
            raise WaymarkError(f"What answers at {self.url} is not Waymark. "
                               "Name another address with --url or WAYMARK_URL.") from None

    def file(self, path: str) -> bytes:
        """A file the app answers with, such as a table as CSV or as a workbook."""
        return self._request("GET", "/api/" + path.lstrip("/"), raw=True)[2]

    def probe_health(self) -> dict[str, Any] | None:
        try:
            _, _, text = self._request("GET", "/health")
            data = json.loads(text)
            return data if isinstance(data, dict) and data.get("ok") else None
        except (WaymarkError, json.JSONDecodeError):
            return None

    def health(self) -> bool:
        return bool(self.probe_health())


def rpc_error(error: dict, before: str = "") -> WaymarkError:
    """A JSON-RPC error as ours: with the app's own code where its data has one, else with the number of the protocol."""
    data = error.get("data") if isinstance(error.get("data"), dict) else {}
    return WaymarkError(before + str(error.get("message", error)), code=data.get("code") or error.get("code"), data=data)


def http_error(code: int, body: bytes) -> WaymarkError:
    text = body.decode("utf-8", "replace")
    error_code, data = None, None
    try:
        answer = json.loads(text)
        message = answer.get("error") or text
        if isinstance(message, dict):  # /mcp answers in JSON-RPC, everything else with error and code
            return rpc_error(message, f"HTTP {code}: ")
        if code in (401, 403, 409) or isinstance(answer.get("code"), str):  # who may do this, or not now
            error_code, data = answer.get("code"), answer
    except (json.JSONDecodeError, AttributeError):
        # Up to 0.41 the app answered with a page when it had no such route, or failed.
        page = re.search(r"<pre>(.*?)(?:<br>|</pre>)", text, re.S)
        message = html.unescape(page.group(1)) if page else text
        if code == 404 and re.match(r"Cannot [A-Z]+ /", message):
            message += f" (this Waymark is of another version than the command line, which is {__version__})"
    return WaymarkError(f"HTTP {code}: {message}", code=error_code, data=data)


def compact(values: Iterable[str], width: int) -> str:
    text = " ".join(values)
    return text if len(text) <= width else text[: width - 1] + "…"
