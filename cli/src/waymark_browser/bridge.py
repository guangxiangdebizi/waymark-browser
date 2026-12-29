"""stdio <-> Streamable HTTP bridge so stdio-only MCP clients can drive Waymark.

Usage in an MCP client config:  {"command": "waymark", "args": ["mcp"]}
"""
from __future__ import annotations

import copy
import json
import sys
import threading
from typing import Any, Callable, TextIO

from .client import AnswerLostError, Client, NotRunningError, WaymarkError

UNKNOWN_SESSION = -32001  # Waymark was started anew, or nobody used the session for hours (src/server.ts)
GOODBYE_SECONDS = 5.0


class Call(threading.Thread):
    """One request on its way, in a thread of its own: a long one holds up neither a ping nor its own cancellation."""

    def __init__(self, bridge: Bridge, message: dict):
        super().__init__(daemon=True)
        self.bridge, self.message = bridge, message
        self.cancelled = False
        self.taken = threading.Event()  # Waymark has the request, or it failed

    def run(self) -> None:
        try:
            replies = self.bridge.send(self.message, self.taken.set)
        except Exception as error:  # the client waits for an answer whatever went wrong
            text = str(error) if isinstance(error, WaymarkError) else f"{type(error).__name__}: {error}"
            replies = [{"jsonrpc": "2.0", "id": self.message["id"], "error": {"code": -32000, "message": text}}]
        self.taken.set()
        # MCP gives a cancelled request no answer.
        for message in () if self.cancelled else replies:
            self.bridge.emit(message)
        self.bridge.running.discard(self)


class Bridge:
    def __init__(self, client: Client, stdout: TextIO, on_down: Callable[[], bool] | None = None):
        self.client, self.stdout, self.on_down = client, stdout, on_down
        self.opening: dict | None = None  # what the client said to open its session
        self.running: set[Call] = set()
        self.unheard = False  # the client has closed our output
        self.writing, self.mending = threading.Lock(), threading.Lock()

    def emit(self, message: dict) -> None:
        # ASCII-only JSON (\uXXXX escapes) is valid in any console code page, and costs a model nothing: the client
        # decodes the JSON before the text reaches it.
        with self.writing:
            try:
                self.stdout.write(json.dumps(message, ensure_ascii=True) + "\n")
                self.stdout.flush()
            except (OSError, ValueError):
                self.unheard = True

    # ----- from the client -----
    def take(self, message: Any) -> None:
        method = message.get("method") if isinstance(message, dict) else None
        if method and "id" in message:
            call = Call(self, message)
            self.running.add(call)
            if method == "initialize":  # all that follows needs its session
                self.opening = message
                call.run()
                return
            call.start()
            # Calls reach Waymark in the order in which they were made, and before their own cancellation.
            while not call.taken.wait(1):  # without a limit nothing could interrupt it on Windows
                pass
            return
        if method == "notifications/cancelled":
            wanted = (message.get("params") or {}).get("requestId")
            meant = [call for call in list(self.running) if call.message["id"] == wanted]
            if not meant:
                return  # answered already
            for call in meant:
                call.cancelled = True
        try:
            for reply in self.send(message):
                self.emit(reply)
        except WaymarkError as error:
            print(f"waymark mcp: {error}", file=sys.stderr, flush=True)

    # ----- to Waymark -----
    def send(self, message: Any, taken: Callable[[], None] | None = None) -> list[dict]:
        """Send one message. It is sent again only when nothing had read it: Waymark was not there, or did not know the session."""
        started = reopened = False
        while True:
            client = copy.copy(self.client)  # it keeps the time limit of the call it is making
            client.on_taken = taken
            try:
                replies = client.post_rpc(message)
                if client.session_id and message is self.opening:
                    self.client = client
                return replies
            except AnswerLostError:
                raise  # sent once already: the client decides whether to repeat it
            except NotRunningError:
                if started or not self.start():
                    raise
                started = True
            except WaymarkError as error:
                if reopened or error.code != UNKNOWN_SESSION or not self.opening:
                    raise
                self.reopen(client.session_id)
                reopened = True

    def start(self) -> bool:
        """Start Waymark, once however many calls need it."""
        if not self.on_down:
            return False
        with self.mending:
            return self.client.health() or self.on_down()

    def reopen(self, lost: str | None) -> None:
        """Open a session in place of the lost one, as the client opened its own; once however many calls found it gone."""
        with self.mending:
            if self.client.session_id != lost:
                return
            client = copy.copy(self.client)
            client.session_id = None
            answer = next(item for item in client.post_rpc({**self.opening, "id": "waymark-bridge"}) if "method" not in item)
            if "error" in answer:
                raise WaymarkError(f"Waymark does not know this session any more and opened no new one: {answer['error'].get('message')}")
            client.post_rpc({"jsonrpc": "2.0", "method": "notifications/initialized"})
            self.client = client
        # It may be another version, with other tools.
        for kind, what in (answer["result"].get("capabilities") or {}).items():
            if isinstance(what, dict) and what.get("listChanged"):
                self.emit({"jsonrpc": "2.0", "method": f"notifications/{kind}/list_changed"})

    def end(self) -> None:
        """Tell Waymark that the client has gone; it cannot see that by itself, and kept the session for hours."""
        self.client.timeout = GOODBYE_SECONDS
        self.client.end_session()


def serve(client: Client, stdin: TextIO = sys.stdin, stdout: TextIO = sys.stdout, on_down: Callable[[], bool] | None = None) -> int:
    bridge = Bridge(client, stdout, on_down)
    try:
        for line in stdin:
            if not line.strip():
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                bridge.emit({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
                continue
            for item in message if isinstance(message, list) else [message]:
                bridge.take(item)
        # What was asked is still answered, as long as somebody listens.
        while (owed := [call for call in list(bridge.running) if not call.cancelled]) and not bridge.unheard:
            owed[0].join(0.5)
    finally:
        bridge.end()
    return 0
