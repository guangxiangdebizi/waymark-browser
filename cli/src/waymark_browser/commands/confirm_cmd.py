"""`waymark confirm`: a person's answer to an action that waits for one (#102)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import quote, urlsplit


def add_confirm_parser(sub: Any) -> None:
    p = sub.add_parser("confirm", help="see and answer the actions that wait for your yes (safety mode review-writes or review)")
    p.add_argument("action", nargs="?", default="list", choices=["list", "allow", "deny"])
    p.add_argument("id", nargs="?", help="with allow and deny: the id from the list, or its beginning; left out when only one waits")
    p.add_argument("--text", help="with allow: send this wording instead of the draft")
    p.add_argument("--takeover", action="store_true", help="with deny: also take the tab over, to do it yourself")


def seconds_left(item: dict, now: datetime | None = None) -> int:
    until = datetime.fromisoformat(item["expiresAt"].replace("Z", "+00:00"))
    return max(0, round((until - (now or datetime.now(timezone.utc))).total_seconds()))


def show_pending(pending: list[dict]) -> str:
    if not pending:
        return "Nothing waits for your answer."
    lines = []
    for item in pending:
        lines.append(f"{item['requestId'][:8]}  {item['summary']}  on {urlsplit(item['url']).netloc or item['url']}  (tab {item['pageId']}, {seconds_left(item)} s left)")
        if item.get("taskName"):
            lines.append(f"    task: {item['taskName']}")
        lines += [f"    why:  {reason}" for reason in item.get("reasons", [])[:2]]
        for field in item.get("draftPreview") or []:
            text = "(hidden)" if field.get("masked") else field["snippet"].replace("\n", " / ") + (" …" if field["charCount"] > len(field["snippet"]) else "")
            lines.append(f"    {field['fieldLabel'] or 'text'} [{field['charCount']}]: {text}")
    lines.append("Answer with: waymark confirm allow ID  or  waymark confirm deny ID")
    return "\n".join(lines)


def pick(pending: list[dict], wanted: str | None) -> dict:
    found = [item for item in pending if not wanted or item["requestId"].startswith(wanted)]
    if len(found) == 1:
        return found[0]
    if not pending:
        raise SystemExit("Nothing waits for your answer: it was answered elsewhere, or its time ran out (which counts as a no).")
    raise SystemExit((f"No open confirmation starts with {wanted!r}." if wanted and not found else "More than one waits; name the one you mean.") + "\n" + show_pending(found or pending))


def run_confirm_cmd(client: Any, args: Any, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    if args.action != "allow" and args.text is not None:
        raise SystemExit("--text belongs to confirm allow")
    if args.action != "deny" and args.takeover:
        raise SystemExit("--takeover belongs to confirm deny")
    pending = client.api("safety/pending")["pending"]
    if args.action == "list":
        emit({"pending": pending} if as_json else show_pending(pending), as_json)
        return
    # The answer is a person's. An agent's shell carries its marker, and the server refuses it for the same reason.
    if client.headers.get("X-Waymark-Agent") and client.headers.get("X-Waymark-Agent-Source") != "tty":
        raise SystemExit("A confirmation is answered by a person, and this shell belongs to an agent. Answer in the Waymark window, in its console, or in a terminal of your own.")
    item = pick(pending, args.id)
    client.headers["X-Waymark-Local-Settings"] = "cli"
    body: dict[str, Any] = {"decision": "allow" if args.action == "allow" else "deny-takeover" if args.takeover else "deny"}
    if args.text is not None:
        body["editedValue"] = args.text
    result = client.api(f"safety/pending/{quote(item['requestId'])}/decide", body)
    said = {"allow": "Allowed once", "deny": "Denied", "deny-takeover": f"Denied; tab {item['pageId']} is yours until you give it back"}[body["decision"]]
    emit(result if as_json else f"{said}: {item['summary']}", as_json)
