"""Live browser fingerprint probe CLI (`waymark doctor fingerprint`) and local browser engine detection (#98)."""
from __future__ import annotations

import json
import os
import shutil
import sys
import urllib.parse
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

from .client import Client, NotRunningError, WaymarkError, exit_code
from .verify_release import VerificationError, version_key

STATUS_LABELS = {
    "pass": "PASS",
    "fail": "FAIL",
    "not_verified": "NOT_VERIFIED",
}


def _playwright_cache_dir(platform_name: str, env: Mapping[str, str]) -> Path:
    override = (env.get("PLAYWRIGHT_BROWSERS_PATH") or "").strip()
    if override and override != "0":
        return Path(override)
    home = Path.home()
    if platform_name == "win32":
        local = env.get("LOCALAPPDATA") or str(home / "AppData" / "Local")
        return Path(local) / "ms-playwright"
    if platform_name == "darwin":
        return home / "Library" / "Caches" / "ms-playwright"
    return home / ".cache" / "ms-playwright"


def _playwright_browser_candidates(cache_dir: Path, prefix: str, platform_name: str) -> list[Path]:
    if not cache_dir.is_dir():
        return []
    dirs = sorted(
        (d for d in cache_dir.iterdir() if d.is_dir() and d.name.startswith(f"{prefix}-")),
        key=lambda p: p.name,
        reverse=True,
    )
    out: list[Path] = []
    for folder in dirs:
        if prefix == "chromium":
            if platform_name == "win32":
                out.extend([folder / "chrome-win64" / "chrome.exe", folder / "chrome-win" / "chrome.exe"])
            elif platform_name == "darwin":
                out.extend([
                    folder / "chrome-mac-arm64" / "Google Chrome for Testing.app" / "Contents" / "MacOS" / "Google Chrome for Testing",
                    folder / "chrome-mac" / "Chromium.app" / "Contents" / "MacOS" / "Chromium",
                ])
            else:
                out.extend([folder / "chrome-linux64" / "chrome", folder / "chrome-linux" / "chrome"])
        elif prefix == "firefox":
            if platform_name == "win32":
                out.append(folder / "firefox" / "firefox.exe")
            elif platform_name == "darwin":
                out.append(folder / "firefox" / "Nightly.app" / "Contents" / "MacOS" / "firefox")
            else:
                out.append(folder / "firefox" / "firefox")
    return out


def _first_existing(candidates: list[Path | str | None]) -> str | None:
    for item in candidates:
        if not item:
            continue
        path = Path(item)
        if path.is_file():
            return str(path)
    return None


def detect_local_engines(
    app_dir: Path | None = None,
    *,
    platform_name: str | None = None,
    env: Mapping[str, str] | None = None,
    which: Callable[[str], str | None] = shutil.which,
) -> dict[str, str | None]:
    """Detect locally installed browser engines: Chrome, Edge, Chromium, Firefox, Electron."""
    plat = platform_name or sys.platform
    environ = os.environ if env is None else env
    home = Path.home()
    cache = _playwright_cache_dir(plat, environ)

    if plat == "win32":
        pf = Path(environ.get("PROGRAMFILES") or r"C:\Program Files")
        pf86 = Path(environ.get("PROGRAMFILES(X86)") or r"C:\Program Files (x86)")
        local = Path(environ.get("LOCALAPPDATA") or str(home / "AppData" / "Local"))
        chrome_paths: list[Path | str | None] = [
            pf / "Google" / "Chrome" / "Application" / "chrome.exe",
            pf86 / "Google" / "Chrome" / "Application" / "chrome.exe",
            local / "Google" / "Chrome" / "Application" / "chrome.exe",
        ]
        edge_paths: list[Path | str | None] = [
            pf86 / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            pf / "Microsoft" / "Edge" / "Application" / "msedge.exe",
            local / "Microsoft" / "Edge" / "Application" / "msedge.exe",
        ]
        chromium_paths: list[Path | str | None] = [
            environ.get("WAYMARK_CHROME"),
            *_playwright_browser_candidates(cache, "chromium", plat),
            local / "Chromium" / "Application" / "chrome.exe",
            pf / "Chromium" / "Application" / "chrome.exe",
        ]
        firefox_paths: list[Path | str | None] = [
            pf / "Mozilla Firefox" / "firefox.exe",
            pf86 / "Mozilla Firefox" / "firefox.exe",
            *_playwright_browser_candidates(cache, "firefox", plat),
        ]
        electron_rel = Path("node_modules") / "electron" / "dist" / "electron.exe"
    elif plat == "darwin":
        chrome_paths = [
            Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            home / "Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ]
        edge_paths = [
            Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            home / "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
        chromium_paths = [
            environ.get("WAYMARK_CHROME"),
            *_playwright_browser_candidates(cache, "chromium", plat),
            Path("/Applications/Chromium.app/Contents/MacOS/Chromium"),
            home / "Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
        firefox_paths = [
            Path("/Applications/Firefox.app/Contents/MacOS/firefox"),
            home / "Applications/Firefox.app/Contents/MacOS/firefox",
            *_playwright_browser_candidates(cache, "firefox", plat),
        ]
        electron_rel = Path("node_modules") / "electron" / "dist" / "Electron.app" / "Contents" / "MacOS" / "Electron"
    else:
        chrome_paths = [Path("/usr/bin/google-chrome"), Path("/usr/bin/google-chrome-stable"), Path("/opt/google/chrome/chrome"), which("google-chrome"), which("google-chrome-stable")]
        edge_paths = [Path("/usr/bin/microsoft-edge"), Path("/usr/bin/microsoft-edge-stable"), Path("/opt/microsoft/msedge/msedge"), which("microsoft-edge")]
        chromium_paths = [
            environ.get("WAYMARK_CHROME"),
            *_playwright_browser_candidates(cache, "chromium", plat),
            Path("/usr/bin/chromium"),
            Path("/usr/bin/chromium-browser"),
            Path("/snap/bin/chromium"),
            which("chromium"),
            which("chromium-browser"),
        ]
        firefox_paths = [
            Path("/usr/bin/firefox"),
            Path("/usr/bin/firefox-esr"),
            Path("/snap/bin/firefox"),
            which("firefox"),
            *_playwright_browser_candidates(cache, "firefox", plat),
        ]
        electron_rel = Path("node_modules") / "electron" / "dist" / "electron"

    electron_paths: list[Path | str | None] = [which("electron")]
    if app_dir is not None:
        electron_paths.insert(0, app_dir / electron_rel)
        electron_paths.insert(1, app_dir / "node_modules" / "electron" / "package.json")

    return {
        "chrome": _first_existing(chrome_paths),
        "edge": _first_existing(edge_paths),
        "chromium": _first_existing(chromium_paths),
        "firefox": _first_existing(firefox_paths),
        "electron": _first_existing(electron_paths),
    }


def doctor_engines_row(app_dir: Path | None = None, health: dict[str, Any] | None = None) -> tuple[str, str, bool]:
    """Build the browser-engines row for `waymark doctor`: from the running app's engine registry (#99) when it reports one."""
    reported = (health or {}).get("engines")
    if isinstance(reported, list) and reported:
        found = [row for row in reported if isinstance(row, dict) and row.get("executablePath")]
        if not found:
            return ("Engines", "none detected (install Chrome, Edge, Chromium, Firefox or run `waymark setup`)", True)
        stale = [row for row in found if row.get("freshness") == "stale"]
        parts = [f"{row.get('id')} {row.get('version') or '(version unknown)'}" + (" - stale, 2+ majors behind the local Chrome" if row in stale else "") for row in found]
        return ("Engines", ", ".join(parts), not stale)
    detected = detect_local_engines(app_dir)
    names = [name for name, path in detected.items() if path]
    text = ", ".join(names) if names else "none detected (install Chrome, Edge, Chromium, Firefox or run `waymark setup`)"
    return ("Engines", text, True)


def version_sync_rows(
    info: dict[str, Any] | None,
    directory: Path | None,
    current_version: str,
    cli_url: str,
    norm_path: Callable[[str], str],
    record: dict[str, Any] | None = None,
) -> list[tuple[str, str, bool]]:
    """`directory`: what `waymark start` would start. `record`: install.json, which an upgrade in place wrote if it names a port."""
    if not info or not info.get("version"):
        return []
    srv_ver, srv_dir = str(info["version"]), str(info.get("appDir") or "")
    sync_ok = srv_ver == current_version and (not (directory and srv_dir) or norm_path(srv_dir) == norm_path(str(directory)))
    if sync_ok:
        return [("Version sync", f"in sync (v{current_version})", True)]
    daemon_desc = f"v{srv_ver} ({srv_dir})" if srv_dir else f"v{srv_ver}"
    starts = _folder_version(directory) or current_version
    if _older(current_version, srv_ver) or _older(starts, srv_ver):
        # Restarting the instance would take it back to an old release (#314).
        script, port = Path(srv_dir) / "scripts" / "start_record.py", urllib.parse.urlsplit(cli_url).port or 80
        # The script changes the record of this port. What `waymark setup` installed is another folder, and comes first.
        decides = (record or {}).get("port") == port and directory is not None and norm_path(str((record or {}).get("app_dir"))) == norm_path(str(directory))
        behind = directory is not None and _older(starts, srv_ver)
        remedy = (f'python "{script}" {port}' if decides and srv_dir and script.is_file()
                  else f"install v{srv_ver} of the command line" + (", then run `waymark setup`" if behind else ""))
        what = f"this command line is v{current_version}" + (f" and `waymark start` would start v{starts} ({directory}) - bring them along" if behind else " - bring it along")
        return [("Version sync", f"what runs is newer, {daemon_desc}: {what}: {remedy}", False)]
    inst_desc = f"v{starts} ({directory})" if directory else f"v{current_version}"
    return [("Version sync", f"daemon is {daemon_desc}, installed is {inst_desc} - restart the Waymark instance on {cli_url}", False)]


def _folder_version(directory: Path | None) -> str | None:
    try:
        return str(json.loads((directory / "package.json").read_text(encoding="utf-8-sig"))["version"]) if directory else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _older(a: str, b: str) -> bool:
    try:
        return version_key(a) < version_key(b)
    except VerificationError:
        return False


def print_doctor_rows(rows: list[tuple[str, str, bool]], steps: list[str], as_json: bool = False) -> int:
    if as_json:
        print(json.dumps({"ok": all(ok for _, _, ok in rows), "checks": [{"name": name, "ok": ok, "detail": value} for name, value, ok in rows], "next": steps}, ensure_ascii=False, indent=2))
        return 0 if all(ok for _, _, ok in rows) else 1
    width = max(len(name) for name, _, _ in rows)
    for name, value, ok in rows:
        print(f"{'OK ' if ok else '!! '} {name.ljust(width)}  {value}")
    for line in steps:
        print(line)
    return 0 if all(ok for _, _, ok in rows) else 1


def format_fingerprint_report(report: dict[str, Any]) -> str:
    """Format a live-browser fingerprint probe JSON report for terminal output."""
    lines = [
        f"Fingerprint Probe ({report.get('mode', 'live-browser-probe')})",
        f"Profile: {report.get('profile', 'default')} | Engine: {report.get('engine', 'unknown')}",
        "",
    ]
    checks = report.get("checks") or []
    id_width = max((len(str(item.get("id", ""))) for item in checks), default=12)
    for item in checks:
        status = STATUS_LABELS.get(str(item.get("status", "")), str(item.get("status", "UNKNOWN")).upper())
        check_id = str(item.get("id", ""))
        detail = str(item.get("detail", ""))
        lines.append(f"[{status:<12}] {check_id.ljust(id_width)}  {detail}")

    not_verified = report.get("notVerifiedReasons") or {}
    if isinstance(not_verified, dict) and not_verified:
        lines.append("")
        lines.append("Explicitly Not Verified:")
        for key, reason in not_verified.items():
            lines.append(f"  - {key}: {reason}")

    summary = report.get("summary") or {}
    warnings = f"{summary['warnings']} warning, " if summary.get("warnings") else ""
    lines.append("")
    lines.append(
        f"Summary: {summary.get('pass', 0)} pass, {summary.get('fail', 0)} fail, "
        f"{warnings}{summary.get('notVerified', 0)} not_verified (total {summary.get('total', len(checks))})"
    )
    return "\n".join(lines)


def run_doctor_fingerprint(
    url: str | None = None,
    profile: str | None = None,
    as_json: bool = False,
    compare_profile: str | None = None,
    *,
    client: Client | None = None,
) -> int:
    """Invoke `GET /api/doctor/fingerprint` and render PASS / FAIL / NOT_VERIFIED results."""
    api_client = client or Client(url, timeout=60)
    params: dict[str, str] = {}
    if profile:
        params["profile"] = profile
    if compare_profile:
        params["compareProfile"] = compare_profile
    route = "doctor/fingerprint" + (f"?{urllib.parse.urlencode(params)}" if params else "")
    try:
        report = api_client.api(route)
    except NotRunningError as error:
        hint = f"Waymark is not running at {api_client.url}. Start Waymark (`waymark start`) or pass --url <base_url>."
        if as_json:
            print(json.dumps({"ok": False, "code": error.code or "CONNECTION_LOST", "error": str(error), "hint": hint}, ensure_ascii=False, indent=2))
        else:
            print(f"waymark doctor fingerprint: {error}", file=sys.stderr)
            print(f"hint: {hint}", file=sys.stderr)
        return exit_code(error.code)
    except WaymarkError as error:
        if as_json:
            print(json.dumps({"ok": False, "code": error.code or "ERROR", "error": str(error)}, ensure_ascii=False, indent=2))
        else:
            print(f"waymark doctor fingerprint: {error}", file=sys.stderr)
        return exit_code(error.code)

    if as_json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(format_fingerprint_report(report))

    checks = report.get("checks") or []
    has_fail = any(item.get("status") == "fail" for item in checks) or report.get("summary", {}).get("ok") is False or report.get("ok") is False
    return 1 if has_fail else 0
