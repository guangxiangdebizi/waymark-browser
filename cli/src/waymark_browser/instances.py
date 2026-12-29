"""The Waymarks of this user on this computer, from what they left in ~/.waymark. No port is scanned."""
from __future__ import annotations

import contextlib
import http.client
import json
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Iterable

from .client import DEFAULT_URL

DEFAULT_PORT = urllib.parse.urlsplit(DEFAULT_URL).port or 9510


def _load(path: Path) -> dict:
    try:
        found = json.loads(path.read_text(encoding="utf-8-sig"))
        return found if isinstance(found, dict) else {}
    except (OSError, ValueError):
        return {}


def of_the_app(home: Path) -> set:
    """Where the Waymark in the app folder runs, by what `waymark setup` and `waymark start` left."""
    ports = {_load(home / "install.json").get("port")}
    with contextlib.suppress(ValueError, AttributeError):
        ports.add(urllib.parse.urlsplit(_load(home / "app.json").get("url") or "").port)
    return ports


def recorded(home: Path) -> list[int]:
    """The ports of Waymarks that were set up or started here: a port of their own, the CLI's, the updater's, the sign-in entry's."""
    ports = {int(folder.name) for folder in (home / "instances").glob("*/") if folder.name.isdigit()} | of_the_app(home)
    targets = _load(home / "service.json").get("targets")
    ports.update(item.get("port") for item in (targets if isinstance(targets, list) else []) if isinstance(item, dict))
    ledger = home / "rollout.sqlite"
    if ledger.is_file():
        from . import routing
        with contextlib.suppress(SystemExit):  # a ledger that cannot be read says nothing here
            found = routing.snapshot(ledger)
            ports.update([found["currentPort"], *map(int, found["pinCounts"])])
    return sorted(port for port in ports if type(port) is int and 0 < port < 65536)


def health(url: str) -> dict | None:
    """GET /health of an address on this computer; None unless it answers as ready. No redirect, no proxy, no token."""
    parts = urllib.parse.urlsplit(url)
    cls = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
    # A listener on this computer takes the connection at once, however busy its program is. Without the limit Windows
    # looks for one at a closed port for two seconds.
    connection = cls(parts.hostname, parts.port, timeout=0.7)
    try:
        connection.connect()
        connection.sock.settimeout(5)
        connection.request("GET", "/health")
        reply = connection.getresponse()
        raw = reply.read(65537) if reply.status == 200 else b""
        info = json.loads(raw) if len(raw) <= 65536 else None
        return info if isinstance(info, dict) and info.get("ok") else None
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def is_waymark(info: dict | None) -> bool:
    """Another program's server may have a /health that says ok, too."""
    return bool(info) and info.get("mcp") == "/mcp"


def answering(ports: Iterable[int], probe: Callable[[str], dict | None] = health) -> dict[int, dict]:
    """{port: what its Waymark says of itself}, without the ports where none answers."""
    asked = sorted(set(ports))
    if not asked:
        return {}
    with ThreadPoolExecutor(max_workers=min(len(asked), 16)) as pool:
        answers = pool.map(lambda port: probe(f"http://127.0.0.1:{port}"), asked)
        return {port: info for port, info in zip(asked, answers) if is_waymark(info)}
