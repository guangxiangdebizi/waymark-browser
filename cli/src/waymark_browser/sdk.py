"""Sequential Python calls sharing the CLI's routing, identity and MCP semantics."""
from __future__ import annotations

import http.client
from types import SimpleNamespace
from urllib.parse import urlsplit

from . import identity
from .client import Client, WaymarkError, is_loopback


class WaymarkClient(Client):
    """Use as a context manager, one per serial stream of calls. No automatic replay."""

    def __init__(self, url: str | None = None, *, agent: str | None = None, session: str | None = None,
                 window: str | None = None, timeout: float = 120.0):
        if not url:
            from . import routing
            args = SimpleNamespace(command="call", url=url, agent=agent, session=session, window=window)
            try:
                routing.apply(args)
            except SystemExit as error:
                raise WaymarkError(str(error)) from error
            url = args.url
        super().__init__(url, timeout, headers=identity.detect(agent, session, window).cli_headers())
        parts = urlsplit(self.url)
        if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None or parts.query or parts.fragment:
            raise ValueError("Use an HTTP(S) Waymark base URL without credentials, query or fragment")
        self._connection = None
        if is_loopback(self.url):
            factory = http.client.HTTPConnection if parts.scheme == "http" else http.client.HTTPSConnection
            self._connection = factory(parts.hostname, parts.port, timeout=self.timeout)

    def _open(self, request):
        conn = self._connection
        if conn is None:  # Preserve the CLI's proxy policy for non-local URLs.
            return super()._open(request)
        if conn.sock is not None:
            conn.sock.settimeout(self.timeout)
        conn.request(request.get_method(), request.selector, request.data, dict(request.header_items()))
        return conn.getresponse()

    def _request(self, *args, **kwargs):
        try:
            return super()._request(*args, **kwargs)
        except Exception:
            # A partially sent command might already have had side effects. Only the next call reconnects.
            self.close()
            raise

    def close(self) -> None:
        if self._connection is not None:
            self._connection.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
