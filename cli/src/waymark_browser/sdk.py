"""Sequential Python calls sharing the CLI's routing, identity and MCP semantics."""
from __future__ import annotations

import http.client
import json
import re
import selectors
import time
from collections.abc import Iterator
from contextlib import contextmanager
from types import SimpleNamespace
from urllib.parse import quote, urlsplit

from . import identity
from .client import USUAL_TIMEOUT, Client, WaymarkError, is_loopback


# How long the app keeps an idle connection, when its answer does not say so (KEEP_ALIVE_MS in src/server.ts).
KEEP_ALIVE_SECONDS = 60.0


def closed_by_peer(sock) -> bool:
    """Whether an idle connection has something to read: its end, as nobody asked for an answer."""
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(sock, selectors.EVENT_READ)
            return bool(selector.select(0))
    except (OSError, ValueError):
        return True


class WaymarkClient(Client):
    """Use as a context manager, one per serial stream of calls. No automatic replay.

    A connection that sat idle for as long as the app keeps one is replaced before the next request is written, so a
    pause between two calls costs nothing and repeats nothing.
    """

    def __init__(self, url: str | None = None, *, agent: str | None = None, session: str | None = None,
                 window: str | None = None, timeout: float = USUAL_TIMEOUT, token: str | None = None, job: str | None = None):
        if not url:
            from . import routing
            args = SimpleNamespace(command="call", url=url, agent=agent, session=session, window=window)
            try:
                routing.apply(args)
            except SystemExit as error:
                raise WaymarkError(str(error)) from error
            url = args.url
        super().__init__(url, timeout, headers=identity.detect(agent, session, window, job=job).cli_headers(), token=token)
        parts = urlsplit(self.url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None or parts.query or parts.fragment:
            raise ValueError("Use an HTTP(S) Waymark base URL without credentials, query or fragment")
        self._connection = None
        self._last_used = 0.0
        self._keep_alive = KEEP_ALIVE_SECONDS
        self._idle = 0.0  # how long the connection of the current request had been unused
        if is_loopback(self.url):
            factory = http.client.HTTPConnection if parts.scheme == "http" else http.client.HTTPSConnection
            self._connection = factory(parts.hostname, parts.port, timeout=self.timeout)

    def _open(self, request):
        conn = self._connection
        if conn is None:  # Preserve the CLI's proxy policy for non-local URLs.
            return super()._open(request)
        conn.timeout = self.timeout
        self._idle = time.monotonic() - self._last_used if conn.sock is not None else 0.0
        if conn.sock is not None:
            # The app may end it a moment before its own limit is seen here to be over.
            if self._idle >= self._keep_alive - min(1.0, self._keep_alive / 2) or closed_by_peer(conn.sock):
                conn.close()  # nothing of this request has been sent; http.client opens a new one
                self._idle = 0.0
            else:
                conn.sock.settimeout(self.timeout)
        conn.request(request.get_method(), request.selector, request.data, dict(request.header_items()))
        response = conn.getresponse()
        self._last_used = time.monotonic()
        told = re.search(r"timeout=(\d+)", response.headers.get("Keep-Alive") or "")
        self._keep_alive = float(told.group(1)) if told else KEEP_ALIVE_SECONDS
        return response

    def _idle_note(self) -> str:
        return f" (it had been idle for {self._idle:.0f} s and was closed meanwhile)" if self._idle >= 1 else ""

    def _request(self, *args, **kwargs):
        try:
            answer = super()._request(*args, **kwargs)
            self._last_used = time.monotonic()
            return answer
        except BaseException:  # Ctrl+C as well: its answer must not be taken for that of the next call
            # A partially sent command might already have had side effects. Only the next call reconnects.
            self.close()
            raise

    @contextmanager
    def cdp_lease(self, profile: str = "default", *, ttl: float = 3600, task: str | None = None) -> Iterator[str]:
        """A DevTools address of the profile's browser for another program, until the block ends or `ttl` seconds pass.

        Playwright takes it as it is. The signed-in tabs are in `browser.contexts[0]`, and `is_local=True` lets files
        go by their path:

            with client.cdp_lease(profile="work") as cdp_url, sync_playwright() as p:
                page = p.chromium.connect_over_cdp(cdp_url, is_local=True).contexts[0].new_page()

        The person sees the program as a task and can end it there. While they hold a tab, a step in it fails with
        HUMAN_TAKEOVER; the lease goes on.
        """
        local = {"X-Waymark-Local-Settings": "1"}
        body = {"ttlSeconds": ttl, **({"task": task} if task else {})}
        lease = json.loads(self._request("POST", f"/api/profiles/{quote(profile, safe='')}/cdp-lease", body, local)[2])
        try:
            yield lease["cdpUrl"]
        finally:
            try:
                self._request("DELETE", f"/api/cdp-lease/{lease['id']}", {}, local)
            except (WaymarkError, OSError):
                pass  # Waymark is gone, and the address with it; otherwise the lease ends by itself 30 s after its client.

    def close(self) -> None:
        if self._connection is not None:
            self._connection.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
