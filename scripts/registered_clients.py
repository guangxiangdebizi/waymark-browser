"""Which MCP clients are registered at the port of a Waymark that is moved or closed (#49).

A client keeps the address it was registered with, so an update that opens another port, or closes one, says who still goes
to the old one, with the command that moves them. Nothing here changes a client's file.
"""
from __future__ import annotations

import os
from pathlib import Path
import sys

SOURCE = Path(__file__).resolve().parents[1] / "cli" / "src"


def _find(home: Path):
    """(the CLI's module, the registrations) of the user whose ~/.waymark this is; None for any other folder, and for a
    release whose CLI does not know them yet."""
    if home.name != ".waymark":
        return None
    if "waymark_browser" not in sys.modules and SOURCE.is_dir():
        sys.path.insert(0, str(SOURCE))  # beside this script, and not an older one that is installed
    try:
        from waymark_browser import registrations
    except ImportError:
        return None
    user = home.parent
    # An administrator who works for another account has that account's USERPROFILE set, but still their own of these.
    other = [value for value in (os.environ.get("APPDATA"), os.environ.get("CODEX_HOME")) if value and Path(value).is_relative_to(user.parent) and not Path(value).is_relative_to(user)]
    env = {} if other or user != Path.home() else os.environ
    return registrations, registrations.find(user, user, waymark_home=home, env=env)


def at(home: Path, port: int) -> str | None:
    """The clients registered at this port, in words; None when there are none."""
    found = _find(home)
    items = [item for item in found[1].registrations if item.port == port] if found else []
    return found[0].users(items) if items else None


def move_command(source: int, target: int) -> str:
    return f"waymark clients repair --from {source} --to {target}"


def left_at(home: Path, source: int, target: int) -> dict:
    """For the result of a step after which new work goes to `target`: who still goes to `source`. {} when nobody does."""
    who = at(home, source)
    return {"clients": f"{who} still registered at {source}. To move them: {move_command(source, target)}, then restart them"} if who else {}


def stranded(home: Path) -> list[str]:
    """One sentence for each port where clients are registered and no Waymark answers."""
    found = _find(home)
    if not found:
        return []
    from waymark_browser import instances
    registrations, result = found
    groups = registrations.by_port([item for item in result.registrations if not item.starts])
    answers = instances.answering({*groups, *instances.recorded(home)})
    target = next(iter(answers)) if len(answers) == 1 else "PORT"
    return [f"{registrations.users(items)} registered at {port}, where no Waymark answers. To move them: {move_command(port, target)}" for port, items in groups.items() if port not in answers]
