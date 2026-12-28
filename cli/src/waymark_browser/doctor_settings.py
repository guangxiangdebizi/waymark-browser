"""What `waymark doctor` says about the running app's own settings (#138) and saved sign-ins (#143), from its /health."""

from __future__ import annotations

from typing import Any

Row = tuple[str, str, bool]


def settings_rows(health: dict[str, Any] | None) -> tuple[list[Row], list[str]]:
    """One row for the configuration files, and a line for each key in them that has no effect."""
    if not health:
        return [("Settings", "not checked - Waymark is not running", True)], []
    problems = health.get("settingsProblems")
    if not isinstance(problems, list):  # an older app does not say
        return [], []
    if not problems:
        return [("Settings", "every key in the configuration files is known", True)], []
    many = len(problems) != 1
    return [("Settings", f"{len(problems)} key{'s' if many else ''} in the configuration files {'have' if many else 'has'} no effect", False)], [f"  {item}" for item in problems]


def sign_in_rows(health: dict[str, Any] | None) -> list[Row]:
    """A row only where Windows cannot encrypt cookies in the app's own session, or could not be asked."""
    verdict = (health or {}).get("cookieProtection")
    if verdict == "fails":
        return [("Saved sign-ins", "Windows cannot encrypt cookies in the session Waymark runs in: sign-ins in Chrome, Edge and Chromium last only until the browser closes", False)]
    return [("Saved sign-ins", "not checked - Windows PowerShell gave no answer", True)] if verdict == "unknown" else []


def secret_store_rows(health: dict[str, Any] | None) -> list[Row]:
    """A row only where a password or a subscription could not be kept, or cannot be opened (#337)."""
    secrets = (health or {}).get("secrets") or {}
    return [("Stored passwords", f"cannot be kept now - {secrets.get('error') or 'the key store gave no reason'}", False)] if secrets.get("state") == "unavailable" else []
