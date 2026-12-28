"""Where the MCP clients of this computer look for Waymark, and how to point them at another port (#49).

A client keeps the address it was registered with. When the Waymark behind it moves or was set up on another port, the
client reaches nobody and says no more than ECONNREFUSED. Here the clients' files are read, and only `move` changes one,
on the word of whoever runs `waymark clients repair`.

Of these files only Waymark's own entries are looked at, and of an entry only its name and its HTTP address, or what
follows `--url` for one that starts `waymark mcp`. Headers, tokens and everything else are neither kept nor printed.
"""
from __future__ import annotations

import contextlib
import os
import re
import shutil
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass
from pathlib import Path, PurePath
from typing import Callable, Iterator, Mapping, Sequence

from . import config_text, instances
from .client import is_loopback

PROGRAMS = {"waymark", "waymark-browser", "waymark_browser"}
ADDRESS_FIELDS = ("url", "httpUrl", "serverUrl")
ADDRESS = re.compile(r"(https?://(?:\[[0-9A-Fa-f:]+\]|[^/:?#\s\[\]]+))(:\d+)?((?:/[^?#\s]*)?)([?#]\S*)?$")
FILE_LIMIT = 64 * 1024 * 1024  # ~/.claude.json grows with its history; nothing larger is a settings file
# In a project's folder, beside the user's own files below.
PROJECT_FILES = (("claude-code", ".mcp.json", "mcpServers"), ("codex", ".codex/config.toml", "mcp_servers"),
                 ("cursor", ".cursor/mcp.json", "mcpServers"), ("vscode", ".vscode/mcp.json", "servers"))


@dataclass(frozen=True)
class Registration:
    client: str
    name: str
    scope: str  # user, project, or local: Claude Code's own list for one folder
    folder: str | None  # the project it holds for
    file: Path
    path: tuple  # where the address stands in the file
    address: str
    port: int
    starts: bool  # its bridge starts a Waymark at this address when none answers

    @property
    def endpoint(self) -> str:
        return f"http://127.0.0.1:{self.port}/mcp"

    @property
    def label(self) -> str:
        return f"{self.client} ({self.name})"


@dataclass(frozen=True)
class Found:
    registrations: list[Registration]
    unreadable: list[tuple[str, Path]]  # files that name Waymark and are not valid


def user_files(home: Path, platform: str, env: Mapping[str, str]) -> list[tuple[str, Path, str]]:
    """The files Waymark itself registers in (src/tasks/clients.ts)."""
    app_data = Path(env.get("APPDATA") or home / "AppData" / "Roaming")
    config = Path(env.get("XDG_CONFIG_HOME") or home / ".config")
    settings = app_data if platform == "win32" else home / "Library" / "Application Support" if platform == "darwin" else config
    zed = app_data / "Zed" if platform == "win32" else config / "zed"
    copilot = Path(env.get("COPILOT_HOME") or home / ".copilot")
    opencode = config / "opencode" / "opencode.jsonc"
    return [
        ("claude-code", home / ".claude.json", "mcpServers"),
        ("codex", Path(env.get("CODEX_HOME") or home / ".codex") / "config.toml", "mcp_servers"),
        ("cursor", home / ".cursor" / "mcp.json", "mcpServers"),
        ("vscode", settings / "Code" / "User" / "mcp.json", "servers"),
        ("workbuddy", home / ".workbuddy" / "mcp.json", "mcpServers"),
        ("claude-desktop", settings / "Claude" / "claude_desktop_config.json", "mcpServers"),
        ("qwen-code", home / ".qwen" / "settings.json", "mcpServers"),
        ("gemini-cli", home / ".gemini" / "settings.json", "mcpServers"),
        ("kiro", home / ".kiro" / "settings" / "mcp.json", "mcpServers"),
        ("antigravity", home / ".gemini" / "config" / "mcp_config.json", "mcpServers"),
        ("zed", zed / "settings.json", "context_servers"),
        ("copilot-cli", copilot / "mcp-config.json", "mcpServers"),
        ("opencode", opencode if opencode.exists() else opencode.with_suffix(".json"), "mcp"),
        ("windsurf", home / ".codeium" / "windsurf" / "mcp_config.json", "mcpServers"),
        ("kimi-cli", home / ".kimi" / "mcp.json", "mcpServers"),
        ("qoder", home / ".qoder" / "settings.json", "mcpServers"),
        ("lm-studio", home / ".lmstudio" / "mcp.json", "mcpServers"),
    ]


def local_port(address: str) -> int | None:
    """The port of an address on this computer; None for any other text, one with a ${VARIABLE} as its port included."""
    found = ADDRESS.search(address)
    if not found or not is_loopback(found.group(1)) or found.group(3).rstrip("/") not in ("", "/mcp"):
        return None
    return int(found.group(2)[1:]) if found.group(2) else 443 if found.group(1).startswith("https") else 80


def at_port(address: str, port: int) -> str:
    """The same address, query and all, at another port."""
    return ADDRESS.sub(lambda found: f"{found.group(1)}:{port}{found.group(3)}{found.group(4) or ''}", address)


def _is_mcp(address: str) -> bool:
    found = ADDRESS.search(address)
    return bool(found) and found.group(3).rstrip("/") == "/mcp"


def _address(entry: Mapping[tuple, str]) -> tuple[tuple, str, bool, bool] | None:
    """(where it stands, the address, whether the entry starts Waymark's bridge, whether that starts Waymark)."""
    addresses = [key for key in ADDRESS_FIELDS if (key,) in entry]
    if addresses:
        if len(addresses) != 1 or ("command",) in entry:
            return None
        key = (addresses[0],)
        value = entry[key]
        return (key, value, False, False) if _is_mcp(value) else None
    # OpenCode stores the bridge and its arguments together. Keep the actual array index for repair.
    words = sorted((key, value) for key, value in entry.items() if key[0] == "command")
    words.extend(sorted((key, value) for key, value in entry.items() if key[0] == "args"))
    if not any(PurePath(word.replace("\\", "/")).stem.lower() in PROGRAMS for _, word in words) or "mcp" not in [word for _, word in words]:
        # Another program that is given the address, such as a proxy between stdio and HTTP.
        return next(((key, word, False, False) for key, word in words[1:] if local_port(word) and _is_mcp(word)), None)
    starts = any(word == "--autostart" for _, word in words)
    for (_, word), following in zip(words, words[1:]):
        if word == "--url":
            return (*following, True, starts)
    for key, word in words:
        if word.startswith("--url="):
            return key, word, True, starts
    key = ("env", "WAYMARK_URL")
    return (key, entry[key], True, starts) if key in entry else None  # none given: it goes where the CLI goes


def _flat(entry: dict, client: str) -> dict[tuple, str]:
    """What `_address` needs of a JSON entry."""
    addresses = [key for key in ADDRESS_FIELDS if key in entry]
    if addresses:
        if len(addresses) != 1 or "command" in entry:
            return {}
        key = addresses[0]
        return {(key,): entry[key]} if isinstance(entry[key], str) else {}
    command, args, env = entry.get("command"), entry.get("args"), entry.get("env")
    if client == "opencode" and isinstance(command, list):
        if not all(isinstance(word, str) for word in command):
            return {}
        return {("command", index): word for index, word in enumerate(command)}
    found = {("command",): command,
             **{("args", index): word for index, word in enumerate(args if isinstance(args, list) else [])},
             ("env", "WAYMARK_URL"): env.get("WAYMARK_URL") if isinstance(env, dict) else None}
    return {key: value for key, value in found.items() if isinstance(value, str)}


def _entries(text: str, field: str, client: str) -> Iterator[tuple[tuple, dict[tuple, str]]]:
    """(path of the entry, its strings) of every MCP server the file names. ValueError: the file is not valid."""
    if field == "mcp_servers":
        servers: dict[tuple, dict] = {}
        for item in config_text.texts(text, toml=True):
            if len(item.path) > 2 and item.path[0] == field:
                servers.setdefault(item.path[:2], {})[item.path[2:]] = item.value
        yield from servers.items()
        return
    data, _ = config_text.load_json(text)
    if not isinstance(data, dict):
        raise ValueError("not an object")
    projects = data.get("projects") if client == "claude-code" else None
    for prefix, holder in [((), data), *((("projects", name), item) for name, item in (projects if isinstance(projects, dict) else {}).items())]:
        servers = holder.get(field) if isinstance(holder, dict) else None
        for name, entry in (servers if isinstance(servers, dict) else {}).items():
            if isinstance(entry, dict) and entry.get("disabled") is not True and entry.get("enabled") is not False:
                yield (*prefix, field, name), _flat(entry, client)


def _read(path: Path) -> str | None:
    try:
        if path.stat().st_size > FILE_LIMIT:
            return None
        return path.read_bytes().decode("utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return None


def _known_projects(home: Path) -> list[Path]:
    """The folders Claude Code has worked in. Network paths are left out: reading them may take minutes."""
    try:
        projects = config_text.load_json(_read(home / ".claude.json") or "")[0].get("projects")
    except (ValueError, AttributeError):
        return []
    return [Path(name) for name in (projects if isinstance(projects, dict) else {}) if not name.startswith(("//", "\\\\"))]


def _files(home: Path, cwd: Path, platform: str, env: Mapping[str, str]) -> Iterator[tuple[str, str, Path | None, Path, str]]:
    seen = set()
    around = [cwd, *cwd.parents]
    folders = [*(around[:around.index(home) + 1] if home in around else around), *_known_projects(home)]
    for client, scope, folder, path, field in [*((client, "user", None, path, field) for client, path, field in user_files(home, platform, env)),
                                               *((client, "project", folder, folder / name, field) for folder in folders for client, name, field in PROJECT_FILES)]:
        key = os.path.normcase(os.path.abspath(path))
        if key not in seen:
            seen.add(key)
            yield client, scope, folder, path, field


def find(home: Path | None = None, cwd: Path | None = None, *, waymark_home: Path | None = None, platform: str | None = None,
         env: Mapping[str, str] | None = None, probe: Callable[[str], dict | None] = instances.health) -> Found:
    """Waymark's entries with an address on this computer, in the user's files and in those of the projects known here."""
    home, cwd = home or Path.home(), cwd or Path.cwd()
    sure, others, unreadable = [], [], []
    for client, scope, folder, path, field in _files(home, cwd, platform or sys.platform, os.environ if env is None else env):
        text = _read(path)
        if text is None:
            continue
        try:
            entries = list(_entries(text, field, client))
        except (ValueError, RecursionError):
            if "waymark" in text.lower():
                unreadable.append((client, path))
            continue
        for where, entry in entries:
            address = _address(entry)
            port = local_port(address[1]) if address else None
            if port is None:
                continue
            key, value, bridge, starts = address
            project = where[1] if where[0] == "projects" else str(folder) if folder else None
            item = Registration(client, str(where[-1]), "local" if where[0] == "projects" else scope, project, path, (*where, *key), value, port, starts)
            (sure if bridge or "waymark" in item.name.lower() else others).append(item)
    # An entry that does not say it is Waymark's: only its address can tell, by who answers there or whose port it was.
    ours = {instances.DEFAULT_PORT, *instances.recorded(waymark_home or home / ".waymark")} | {item.port for item in sure}
    ours |= set(instances.answering({item.port for item in others} - ours, probe))
    return Found([*sure, *(item for item in others if item.port in ours)], unreadable)


def by_port(registrations: Sequence[Registration]) -> dict[int, list[Registration]]:
    ports: dict[int, list[Registration]] = {}
    for item in registrations:
        ports.setdefault(item.port, []).append(item)
    return ports


def users(registrations: Sequence[Registration]) -> str:
    """The clients that are meant, each once, and in how many projects when it is more than one."""
    places: dict[str, int] = {}
    for item in registrations:
        places[item.label] = places.get(item.label, 0) + 1
    return ", ".join(label + (f" in {count} places" if count > 1 else "") for label, count in places.items())


def places(registrations: Sequence[Registration]) -> list[str]:
    return [f"- {item.label}: {item.file}" + (f", for {item.folder}" if item.scope == "local" else "") for item in registrations]


def command(port: int | None, source: int | None = None) -> str:
    """The command that moves registrations; without `source` those whose address reaches nobody."""
    return "waymark clients repair" + (f" --from {source}" if source else "") + f" --to {port or 'PORT'}"


# ---------------------------------------------------------------- changing them
def move(registrations: Sequence[Registration], port: int, *, dry_run: bool = False) -> list[dict]:
    """Give these registrations another port. A copy of each file is made first; a file that cannot be changed cleanly is
    left as it is, with the reason."""
    files: dict[Path, list[Registration]] = {}
    for item in registrations:
        files.setdefault(item.file, []).append(item)
    rows = []
    for path, items in files.items():
        row = {"file": str(path), "clients": sorted({item.label for item in items}), "from": sorted({item.port for item in items}), "to": port}
        try:
            backup = _rewrite(path, items, port, dry_run)
            rows.append({**row, "changed": not dry_run, **({"backup": str(backup)} if backup else {})})
        except (OSError, ValueError) as error:
            rows.append({**row, "changed": False, "error": str(error)})
    return rows


def _rewrite(path: Path, items: Sequence[Registration], port: int, dry_run: bool) -> Path | None:
    path = path.resolve()  # behind a link: the file itself, so that the link stays
    before = path.read_bytes()
    text = before.decode("utf-8-sig")
    toml = path.suffix.lower() == ".toml"
    wanted = {item.path: item.address for item in items}
    changes = {found: at_port(found.value, port) for found in config_text.texts(text, toml) if wanted.get(found.path) == found.value}
    if {found.path for found in changes} != set(wanted):
        raise ValueError("the file changed since it was read; run the command again")
    after = (b"\xef\xbb\xbf" if before.startswith(b"\xef\xbb\xbf") else b"") + config_text.replace(text, changes, toml).encode("utf-8")
    if dry_run:
        return None
    mark = uuid.uuid4().hex[:8]
    backup = path.with_name(f"{path.name}.waymark-{mark}.bak")
    shutil.copy2(path, backup)
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=f"{path.name}.waymark-{mark}.")
    try:
        with os.fdopen(handle, "wb") as output:
            output.write(after)
            output.flush()
            os.fsync(output.fileno())
        shutil.copymode(path, temporary)
        if path.read_bytes() != before:
            backup.unlink()
            raise ValueError("another program changed the file at the same moment; run the command again")
        _put(temporary, path)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
    return backup


def _put(source: str, target: Path) -> None:
    """On Windows a program that is reading the file holds it for a moment."""
    for wait in (0.05, 0.1, 0.2, 0.4, 0.8):
        try:
            os.replace(source, target)
            return
        except PermissionError:
            time.sleep(wait)
    os.replace(source, target)
