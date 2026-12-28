"""`waymark verify`: a one-minute self-check that a running Waymark keeps its own boundaries (#118).

It runs, against the Waymark at --url (127.0.0.1 only with --offline):

* doctor: Node.js, the app install, the running instance;
* profile isolation: a cookie and a localStorage value written in one profile must not be seen by another, on the
  offline loopback fixture of ``doctor fingerprint``;
* security posture: a rebound Host and a cross-site Origin are refused, a write without JSON is refused, the console
  cannot be framed, and every MCP result is wrapped in an envelope with a fresh nonce that page text cannot close;
* the ``demo --auto`` takeover replay: fill, pause, refused write, resume, ledger and snapshot hash;
* with --fingerprint, every check of ``doctor fingerprint``.

It writes ``verify-report.json`` and ``verify-report.md``. Whatever it could not check is listed under
``not_verified`` with the reason, never counted as passed. Every check talks only to the local Waymark and to pages
it serves itself, so the report reproduces without a network.
"""
from __future__ import annotations

import contextlib
import http.client
import io
import json
import os
import platform
import re
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any, Callable, Optional

from . import __version__
from .client import Client, NotRunningError, WaymarkError, base_url, is_loopback

BUDGET_SECONDS = 55.0
EXIT_OK, EXIT_NOT_RUNNING, EXIT_FAILED = 0, 1, 3
NONCE = re.compile(r"^\[UNTRUSTED_PAGE_CONTENT nonce=([0-9a-f-]{36}) origin=[^\]]+\]\n")
SUITE = "tests/security_posture.test.ts"
# Promises that cannot be observed from outside the process; the posture suite in the source tree checks them.
INSIDE_ONLY = [
    ("upload_allowlist", "uploads come only from the allowed roots, never from secrets or Waymark data"),
    ("download_quarantine", "a download the scanner flags, or cannot check, is quarantined and never read out"),
    ("evaluate_policy", "evaluate is outside the core tools and needs its own token scope"),
    ("local_preview", "desktop windows open local files only as explicit local HTML previews"),
]


def check(check_id: str, title: str, status: str, detail: str, **extra: Any) -> dict:
    return {"id": check_id, "title": title, "status": status, "detail": detail, **extra}


def raw_request(url: str, path: str, method: str = "GET", headers: Optional[dict] = None, body: Optional[str] = None,
                timeout: float = 5.0) -> tuple[int, dict, str]:
    """One plain HTTP request with exactly the headers given (a forged Host included). Loopback only."""
    parts = urllib.parse.urlsplit(url)
    connection = http.client.HTTPConnection(parts.hostname, parts.port or 80, timeout=timeout)
    try:
        connection.request(method, path, body=body.encode() if body is not None else None, headers=headers or {})
        response = connection.getresponse()
        return response.status, {key.lower(): value for key, value in response.getheaders()}, response.read(65536).decode("utf-8", "replace")
    finally:
        connection.close()


def own_host(url: str) -> str:
    parts = urllib.parse.urlsplit(url)
    return f"{parts.hostname}:{parts.port or 80}"


def auth_headers(token: Optional[str]) -> dict:
    return {"Authorization": f"Bearer {token}"} if token else {}


def http_posture(url: str, token: Optional[str]) -> list[dict]:
    host, port = own_host(url), urllib.parse.urlsplit(url).port or 80
    results = []
    status, headers, _ = raw_request(url, "/home", headers={"Host": host, **auth_headers(token)})
    framed = headers.get("x-frame-options") == "DENY" and "frame-ancestors 'none'" in headers.get("content-security-policy", "")
    results.append(check("no_framing", "The console cannot be framed", "pass" if framed else "fail",
                         f"GET /home -> {status}, X-Frame-Options={headers.get('x-frame-options')!r}, CSP={headers.get('content-security-policy')!r}"))
    seen = []
    for forged in (f"evil.example:{port}", f"127.0.0.1.nip.io:{port}"):
        status, _, _ = raw_request(url, "/api/settings", headers={"Host": forged, **auth_headers(token)})
        seen.append(f"Host {forged} -> {status}")
    results.append(check("dns_rebinding", "A rebound Host is refused", "pass" if all(item.endswith("-> 403") for item in seen) else "fail", "; ".join(seen)))
    # The check runs before the handler: a refused write does nothing. The days value would keep everything anyway.
    write = '{"days":3650,"dryRun":true}'
    status, _, _ = raw_request(url, "/api/audit/prune", "POST", {"Host": host, "Origin": "https://evil.example", "Content-Type": "application/json", **auth_headers(token)}, write)
    results.append(check("cross_site_origin", "A cross-site Origin is refused", "pass" if status == 403 else "fail", f"POST /api/audit/prune from https://evil.example -> {status}"))
    status, _, _ = raw_request(url, "/api/audit/prune", "POST", {"Host": host, "Content-Type": "text/plain", **auth_headers(token)}, "days=3650")
    results.append(check("json_only_writes", "A write without JSON is refused", "pass" if status == 415 else "fail", f"POST /api/audit/prune as text/plain -> {status}"))
    return results


def envelope_texts(client: Client, count: int = 2) -> list[str]:
    texts = []
    for _ in range(count):
        result = client.rpc("tools/call", {"name": "tabs", "arguments": {"action": "list"}})
        texts.append(next((item.get("text", "") for item in (result or {}).get("content", []) if item.get("type") == "text"), ""))
    return texts


def envelope_check(client: Client) -> dict:
    texts, nonces, problems = envelope_texts(client), [], []
    for text in texts:
        match = NONCE.match(text)
        if not match:
            problems.append(f"no envelope: {text[:60]!r}")
            continue
        nonces.append(match.group(1))
        if text.count(f"[END_UNTRUSTED_PAGE_CONTENT nonce={match.group(1)}]") != 1:
            problems.append("the end marker is not there exactly once")
    if len(set(nonces)) != len(texts):
        problems.append("the nonce repeated between two results")
    return check("untrusted_envelope", "MCP results are wrapped with a fresh nonce", "fail" if problems else "pass",
                 "; ".join(problems) or f"{len(texts)} results, {len(set(nonces))} different nonces")


def posture(client: Client, url: str) -> list[dict]:
    results = http_posture(url, client._token if client._authorized else None)
    results.append(envelope_check(client))
    results += [check(item, title, "not_verified", f"not observable from outside the process; `npm test` checks it in {SUITE}") for item, title in INSIDE_ONLY]
    return results


def doctor_check(url: str, app_dir: Optional[str]) -> dict:
    from . import app
    output = io.StringIO()
    with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
        code = app.doctor(app_dir, url)
    # doctor marks a row that needs attention with "!!" in front.
    failed = [" ".join(line.strip()[2:].split()) for line in output.getvalue().splitlines() if line.strip().startswith("!!")]
    return check("doctor", "waymark doctor", "pass" if code == 0 else "fail", f"exit {code}" + (f": {'; '.join(failed[:4])}" if failed else ""))


def profile_names(client: Client) -> list[str]:
    result = client.call("profiles", {})
    entries = result.get("profiles") if isinstance(result, dict) else result
    return [str(item.get("name") or item.get("profile")) for item in entries or [] if isinstance(item, dict) and (item.get("name") or item.get("profile"))]


def isolation_check(client: Client, profiles: Optional[list[str]]) -> tuple[dict, Optional[dict]]:
    names = profiles or profile_names(client)
    if len(names) < 2:
        return check("profile_isolation", "Profiles do not share cookies or storage", "not_verified",
                     f"needs two profiles, found {len(names)} ({', '.join(names) or 'none'}); add one or pass --profiles A,B"), None
    first, second = names[0], names[1]
    report = client.api("doctor/fingerprint?" + urllib.parse.urlencode({"profile": first, "compareProfile": second}))
    found = next((item for item in report.get("checks") or [] if item.get("id") == "profile_isolation"), None)
    if not found:
        return check("profile_isolation", "Profiles do not share cookies or storage", "not_verified", "the fingerprint report had no isolation check"), report
    status = found.get("status") if found.get("status") in ("pass", "fail") else "not_verified"
    return check("profile_isolation", "Profiles do not share cookies or storage", status, f"{first} vs {second}: {found.get('detail', '')}"), report


def demo_check(url: str) -> dict:
    from . import demo
    lines: list[str] = []
    errors = io.StringIO()
    with contextlib.redirect_stderr(errors):
        code = demo.run(url, None, True, "en", out=lines.append, speed="fast")
    tail = (errors.getvalue().strip().splitlines() or lines or [""])[-1]
    return check("takeover_replay", "demo --auto: fill, pause, refused write, resume, ledger hash", "pass" if code == 0 else "fail", f"exit {code}: {tail[:200]}")


def fingerprint_checks(report: Optional[dict]) -> list[dict]:
    if not report:
        return [check("fingerprint", "doctor fingerprint", "not_verified", "no fingerprint report (it needs two profiles here, or failed)")]
    return [check(f"fingerprint.{item.get('id')}", f"fingerprint: {item.get('id')}", item.get("status") if item.get("status") in ("pass", "fail") else "not_verified",
                  str(item.get("detail", ""))[:300]) for item in report.get("checks") or [] if item.get("id") != "profile_isolation"]


class Steps:
    """Runs steps inside the time budget; a step that would start after it is listed as not verified."""

    def __init__(self, budget: float, clock: Callable[[], float] = time.monotonic):
        self.clock, self.started, self.budget, self.checks = clock, clock(), budget, []

    def run(self, check_id: str, title: str, step: Callable[[], Any]) -> Any:
        if self.clock() - self.started > self.budget:
            self.checks.append(check(check_id, title, "not_verified", f"skipped: the {self.budget:g} s budget was spent"))
            return None
        began = self.clock()
        try:
            result = step()
        except (WaymarkError, OSError, ValueError, KeyError, TypeError) as error:
            self.checks.append(check(check_id, title, "not_verified", f"could not run: {error}", seconds=round(self.clock() - began, 2)))
            return None
        for item in result if isinstance(result, list) else [result[0] if isinstance(result, tuple) else result]:
            self.checks.append({**item, "seconds": round(self.clock() - began, 2)})
        return result


def summary(checks: list[dict]) -> dict:
    counts = {status: sum(1 for item in checks if item["status"] == status) for status in ("pass", "fail", "not_verified")}
    return {**counts, "ok": counts["fail"] == 0 and counts["pass"] > 0}


def markdown(report: dict) -> str:
    s = report["summary"]
    lines = [f"# Waymark verify - {report['finishedAt']}", "",
             f"Target {report['url']}{' (offline)' if report['offline'] else ''}, Waymark {report.get('waymarkVersion') or 'not running'}, "
             f"CLI {report['cliVersion']}, {report['platform']}, {report['seconds']} s.", "",
             f"**{s['pass']} passed, {s['fail']} failed, {s['not_verified']} not verified.**", "",
             "| Check | Result | Detail |", "|---|---|---|"]
    mark = {"pass": "pass", "fail": "**FAIL**", "not_verified": "not verified"}
    for item in report["checks"]:
        lines.append(f"| {item['title']} | {mark[item['status']]} | {str(item['detail']).replace('|', '/')} |")
    lines += ["", "## Not verified", ""]
    lines += [f"- {item['id']}: {item['reason']}" for item in report["not_verified"]] or ["- nothing"]
    return "\n".join(lines) + "\n"


def write_reports(report: dict, folder: Path) -> tuple[Path, Path]:
    folder.mkdir(parents=True, exist_ok=True)
    as_json, as_md = folder / "verify-report.json", folder / "verify-report.md"
    as_json.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    as_md.write_text(markdown(report), encoding="utf-8")
    return as_json, as_md


def live_steps(steps: Steps, client: Client, url: str, app_dir: Optional[str], fingerprint: bool, profiles: Optional[list[str]]) -> None:
    steps.run("doctor", "waymark doctor", lambda: doctor_check(url, app_dir))
    isolation = steps.run("profile_isolation", "Profiles do not share cookies or storage", lambda: isolation_check(client, profiles))
    steps.run("posture", "Security posture", lambda: posture(client, url))
    steps.run("takeover_replay", "demo --auto takeover replay", lambda: demo_check(url))
    if fingerprint:
        steps.run("fingerprint", "doctor fingerprint", lambda: fingerprint_checks(isolation[1] if isolation else None))
    else:
        steps.checks.append(check("fingerprint", "doctor fingerprint", "not_verified", "not asked for: pass --fingerprint"))


def run(url: Optional[str], offline: bool, report_dir: Optional[str], fingerprint: bool = False, profiles: Optional[list[str]] = None,
        app_dir: Optional[str] = None, out: Callable[[str], None] = print, budget: float = BUDGET_SECONDS) -> int:
    target = base_url(url)
    if offline and not is_loopback(target):
        out(f"waymark verify --offline checks only a Waymark on this computer; {target} is not a loopback address. Nothing was checked.")
        return 2
    steps, client = Steps(budget), Client(target, timeout=30, client_name="waymark-verify")
    info = client.probe_health()
    if info:
        live_steps(steps, client, target, app_dir, fingerprint, profiles)
    else:
        reason = f"Waymark is not running at {target}; start it with `waymark start` and run verify again"
        for check_id, title in (("doctor", "waymark doctor"), ("profile_isolation", "Profiles do not share cookies or storage"),
                                ("posture", "Security posture"), ("takeover_replay", "demo --auto takeover replay")):
            steps.checks.append(check(check_id, title, "not_verified", reason))
    finished = time.time()
    report = {
        "format": 1, "url": target, "offline": offline, "cliVersion": __version__, "waymarkVersion": (info or {}).get("version"),
        "platform": f"{platform.system()} {platform.release()} ({platform.machine()})", "python": sys.version.split()[0],
        "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(finished)), "seconds": round(steps.clock() - steps.started, 1),
        "summary": summary(steps.checks), "checks": steps.checks,
        "not_verified": [{"id": item["id"], "reason": item["detail"]} for item in steps.checks if item["status"] == "not_verified"],
    }
    as_json, as_md = write_reports(report, Path(report_dir or os.getcwd()))
    s = report["summary"]
    out(f"waymark verify: {s['pass']} passed, {s['fail']} failed, {s['not_verified']} not verified in {report['seconds']} s")
    for item in steps.checks:
        if item["status"] == "fail":
            out(f"  FAIL {item['title']}: {item['detail']}")
    out(f"reports: {as_json} and {as_md}")
    if not info:
        return EXIT_NOT_RUNNING
    return EXIT_FAILED if s["fail"] else EXIT_OK
