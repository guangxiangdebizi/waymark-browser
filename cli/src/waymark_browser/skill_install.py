"""Give coding agents the skill that teaches the cheap way to drive Waymark (#110): `waymark install-skills`.

The skill is copied, never linked: links need administrator rights on Windows. A copy that somebody has edited is left
alone unless --force is given. src/tasks/skillInstall.ts does the same for the button in the console; a test compares them.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import tempfile
from pathlib import Path

NAME = "waymark-browser"
MARK = ".waymark-skill.json"
MORE = "more.md"


def source() -> Path:
    """The folder `skills`: inside the wheel, or beside `cli` in a checkout or release archive."""
    for folder in (Path(__file__).with_name("skills"), Path(__file__).resolve().parents[3] / "skills"):
        if (folder / NAME / "SKILL.md").is_file():
            return folder
    raise SystemExit("The bundled skill is missing from this installation. Reinstall waymark-browser. Nothing was changed.")


def clients() -> list:
    return json.loads((source() / "install-targets.json").read_text("utf-8"))["clients"]


def _digest(data: bytes) -> str:
    # An editor or git may have changed the line ends; that is no edit.
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()


def _write(path: Path, data: bytes) -> None:
    handle, name = tempfile.mkstemp(prefix=".waymark-", dir=path.parent)
    try:
        with os.fdopen(handle, "wb") as out:
            out.write(data)
        os.chmod(name, 0o644)
        os.replace(name, path)
    except BaseException:
        os.unlink(name)
        raise


def fit(text: str, words: int | None = None) -> tuple[str, str]:
    """The skill at the length somebody wants, and what goes into the file beside it (fitSkill in skillInstall.ts).

    There is no length of its own: without `words` all of it is in one file. With a number the sections go in as they come
    while there is room, and the others into more.md, named in the last line, so that an agent opens them when it needs
    them. Nothing is dropped.
    """
    head, *sections = re.split(r"(?m)^(?=## )", text.replace("\r\n", "\n"))
    if words is None or len(text.split()) <= words:
        return text, ""
    room, kept, moved = words - len(head.split()), [], []
    for section in sections:
        size = len(section.split())
        if size <= room:
            room -= size
            kept.append(section)
        else:
            moved.append(section)
    names = "; ".join(section.split("\n", 1)[0][3:].strip() for section in moved)
    return "".join([head, *kept]).rstrip("\n") + f"\n\n## The rest\n\nIn `{MORE}` beside this file. Open it when the task is about one of these: {names}.\n", "".join(moved)


def _words(folder: Path) -> int | None:
    """The length that was chosen for a copy, so that an update keeps it."""
    try:
        words = json.loads((folder / MARK).read_text("utf-8")).get("words")
        return words if isinstance(words, int) and not isinstance(words, bool) and words >= 0 else None
    except (OSError, ValueError, AttributeError):
        return None


def _place(folder: Path, whole: bytes, force: bool, words: int | str | None) -> str:
    """Put the skill into `folder` and say what that meant: installed, updated, current or kept. `words`: None keeps the length it has."""
    length = _words(folder) if words is None else None if words == "all" else int(words)
    fitted, rest = fit(whole.decode("utf-8"), length)
    text = fitted.encode("utf-8")
    skill, mark = folder / "SKILL.md", folder / MARK
    before = skill.read_bytes() if skill.is_file() else None
    if before is not None:
        if _digest(before) == _digest(text) and _words(folder) == length:
            return "current"
        try:
            ours = json.loads(mark.read_text("utf-8")).get("sha256")
        except (OSError, ValueError, AttributeError):
            ours = None
        if ours != _digest(before) and _digest(before) != _digest(text):
            if not force:
                return "kept"
            _write(folder / "SKILL.md.bak", before)
    folder.mkdir(parents=True, exist_ok=True)
    if rest:
        _write(folder / MORE, rest.encode("utf-8"))
    _write(skill, text)
    if not rest:
        (folder / MORE).unlink(missing_ok=True)
    _write(mark, (json.dumps({"sha256": _digest(text), **({"words": length} if length is not None else {})}) + "\n").encode())
    return "installed" if before is None else "updated"


def renew(home: Path) -> list:
    """After an update: the copies that Waymark made and nobody edited get the text of this version. No client gets a first one here."""
    placed = [item["id"] for item in clients() if (home / item["skills"] / NAME / MARK).is_file()]
    return [entry for entry in install(home, placed) if entry["status"] == "updated"] if placed else []


def install(home: Path, only: list | None = None, force: bool = False, words: int | str | None = None) -> list:
    """One entry for each client: {client, label, path, status}. `words`: how long the main file may be, "all" for no limit, None as it was. Without `only`, the clients found on this computer; all of them when none is found."""
    known = clients()
    unknown = [name for name in only or [] if name not in [item["id"] for item in known]]
    if unknown:
        raise SystemExit(f"Unknown client {', '.join(unknown)}. Choose from {', '.join(item['id'] for item in known)}. Nothing was changed.")
    found = [item for item in known if any((home / place).exists() for place in item["found"])]
    chosen = [item for item in known if item["id"] in only] if only else found or known
    text = (source() / NAME / "SKILL.md").read_bytes()
    results = []
    for item in chosen:
        folder = home / item["skills"] / NAME
        entry = {"client": item["id"], "label": item["label"], "path": str(folder / "SKILL.md")}
        other = next((home / place / NAME / "SKILL.md" for place in item.get("also", []) if (home / place / NAME / "SKILL.md").is_file()), None)
        if other is not None and not (folder / "SKILL.md").exists():
            results.append({**entry, "path": str(other), "status": "shared"})
            continue
        try:
            status = _place(folder, text, force, words)
            # Clients that show only skill names need a discoverable entry for a different job.
            if status != "kept":
                for name in item.get("entries", []):
                    into = folder.parent / name
                    placed = _place(into, (source() / name / "SKILL.md").read_bytes(), force, words)
                    if placed == "kept":
                        status, entry["path"] = placed, str(into / "SKILL.md")
                        break
                    if status == "current" and placed != "current":
                        status = "updated"
            results.append({**entry, "status": status})
        except OSError as error:
            results.append({**entry, "status": "failed", "error": error.strerror or str(error)})
    return results


SAID = {
    "installed": "installed", "updated": "updated to this version", "current": "already there, nothing to do",
    "shared": "reads the copy of another client, nothing to do", "kept": "left alone: this copy was edited. --force replaces it and keeps the old one as SKILL.md.bak",
}


def run(args) -> int:
    home = Path(args.home).expanduser() if args.home else Path.home()
    results = renew(home) if args.renew else install(home, args.client, args.force, args.words)
    if args.json:
        print(json.dumps({"ok": all(item["status"] != "failed" for item in results), "clients": results}, indent=2))
    else:
        for item in results:
            print(f"{item['label']}: {SAID.get(item['status']) or 'failed, nothing was changed: ' + item['error']}\n    {item['path']}")
        if any(item["status"] in ("installed", "updated") for item in results):
            print("Restart the agent, or start a new session, so that it finds the skill. Nothing else of it is loaded until a task needs it.")
    return 1 if any(item["status"] == "failed" for item in results) else 0
