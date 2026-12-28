"""`waymark tokens`: who may use the local control plane (#112)."""
from __future__ import annotations

import re
from typing import Any, Callable

UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}


def seconds(text: str) -> int:
    match = re.fullmatch(r"(\d+)([smhdw])", text.strip().lower())
    if not match or not int(match.group(1)):
        raise SystemExit(f"--ttl is a number and a unit (s, m, h, d or w), such as 7d, not {text!r}")
    return int(match.group(1)) * UNITS[match.group(2)]


def names(text: str) -> list[str]:
    return [item for item in (part.strip() for part in text.split(",")) if item]


def add_tokens_parser(sub: Any) -> None:
    p = sub.add_parser("tokens", help="list, create and revoke access tokens, or require them")
    p.add_argument("action", nargs="?", default="list", choices=["list", "create", "revoke", "enable", "disable"],
                   help="enable: from now on every request needs a token (this command line finds its own); disable: as before")
    p.add_argument("id", nargs="?", help="with revoke: the token's id, from the list")
    p.add_argument("--name", help="with create: what the token is for")
    p.add_argument("--scopes", help="with create: comma-separated, from read, act, cookies, evaluate, profiles, admin (default read,act)")
    p.add_argument("--profiles", help="with create: comma-separated profile names; left out, every profile")
    p.add_argument("--ttl", help="with create: how long it lasts, such as 12h or 7d; left out, until revoked")


def show_tokens(mode: str, tokens: list[dict]) -> str:
    lines = [f"mode     {mode}" + ("" if mode == "token" else "  (a request without a token has full access from this computer; waymark tokens enable requires one)")]
    for item in tokens:
        state = "revoked" if item.get("revokedAt") else f"until {item['expiresAt']}" if item.get("expiresAt") else "no end"
        profiles = "every profile" if item["profiles"] == "*" else ", ".join(item["profiles"])
        lines.append(f"{item['id']:<12} {item['name'][:24]:<24} {','.join(item['scopes']):<28} {profiles}  [{state}]")
    return "\n".join(lines if tokens else lines + ["No tokens."])


def run_tokens_cmd(client: Any, args: Any, as_json: bool, emit: Callable[[Any, bool], None]) -> None:
    if args.action != "create" and (args.name or args.scopes or args.profiles or args.ttl):
        raise SystemExit("--name, --scopes, --profiles and --ttl belong to tokens create")
    if (args.action == "revoke") != bool(args.id):
        raise SystemExit("tokens revoke needs an ID from waymark tokens list" if args.action == "revoke" else f"tokens {args.action} takes no ID")
    if args.action == "create":
        body: dict[str, Any] = {"scopes": names(args.scopes or "read,act")}
        if args.name:
            body["name"] = args.name
        if args.profiles:
            body["profiles"] = names(args.profiles)
        if args.ttl:
            body["ttlSeconds"] = seconds(args.ttl)
        made = client.api("tokens", body)
        emit(made if as_json else f"{made['token']}\n\nShown once. Send it as `Authorization: Bearer <token>`, or give it to the command line as WAYMARK_TOKEN.\n"
             + show_tokens(client.api("access")["mode"], [made]), as_json)
    elif args.action == "revoke":
        emit(client.api(f"tokens/{args.id}/revoke", {}), True)
    elif args.action in ("enable", "disable"):
        result = client.api("access", {"mode": "token" if args.action == "enable" else "legacy-loopback"})
        emit(result if as_json else "Every request needs a token now. This command line and `waymark mcp` find theirs; an MCP client registered with an address needs "
             "`waymark mcp` or an Authorization header (waymark tokens create)." if args.action == "enable" else "Programs on this computer need no token now. Tokens you made keep their limits.", as_json)
    else:
        mode, tokens = client.api("access"), client.api("tokens")["tokens"]
        emit({**mode, "tokens": tokens} if as_json else show_tokens(mode["mode"], tokens), as_json)
