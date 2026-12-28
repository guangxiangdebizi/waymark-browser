"""Windows Defender Firewall rules for a desktop release, made before its first start (#190).

Windows keys inbound rules by program path, and every release lives in its own folder (releases/<version>-<commit>), so
each upgrade starts an electron.exe the firewall has never seen. Windows then asks "allow public and private networks?"
in a topmost dialog that nobody answers during an unattended upgrade, and it holds the foreground for other agents.

Before the first start the new electron.exe gets inbound rules in the group "Waymark":

- the decision made for the release it replaces is carried over (protocol, profile, Allow or Block, enabled);
- with no earlier decision, Block: Waymark's control server listens on 127.0.0.1 only, which the firewall does not
  filter. The firewall is stateful: inbound rules decide about traffic that starts outside, while answers to what the
  browser sent belong to that flow. A WebRTC peer that sends first is refused under Block (not measured here).

Rules of the group whose program no longer exists are removed; rules outside the group are never changed. Creating or
removing rules needs an elevated process: without it the result says so, and the upgrade goes on.
"""
from __future__ import annotations

import base64
import json
from pathlib import Path, PureWindowsPath
import subprocess
from typing import Callable

GROUP = "Waymark"
Runner = Callable[..., subprocess.CompletedProcess]


def electron_exe(app: Path) -> Path:
    return Path(app) / "node_modules" / "electron" / "dist" / "electron.exe"


def _ps(value: str) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def _powershell(script: str, runner: Runner) -> tuple[bool, str]:
    """Run a script whose output is base64 JSON (so names come back whole in any code page); (ok, text)."""
    done = runner(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], capture_output=True, timeout=60)
    out = done.stdout.decode("ascii", "replace") if isinstance(done.stdout, bytes) else str(done.stdout or "")
    err = done.stderr.decode("utf-8", "replace") if isinstance(done.stderr, bytes) else str(done.stderr or "")
    return done.returncode == 0, out.strip() if done.returncode == 0 else err.strip()


RULE_FIELDS = ("$r = $_; $a = $r | Get-NetFirewallApplicationFilter; $p = $r | Get-NetFirewallPortFilter; "
               "[pscustomobject]@{ name = $r.Name; display = $r.DisplayName; group = $r.Group; action = [string]$r.Action; "
               "enabled = [string]$r.Enabled; profile = [string]$r.Profile; protocol = [string]$p.Protocol; program = $a.Program }")


def _rules(selector: str, runner: Runner) -> list[dict] | None:
    script = (f"$found = @({selector} | Where-Object {{ $_.Direction -eq 'Inbound' }} | ForEach-Object {{ {RULE_FIELDS} }}); "
              "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject $found)))")
    ok, text = _powershell(script, runner)
    if not ok:
        return None
    try:
        rules = json.loads(base64.b64decode(text) or b"[]")
    except ValueError:
        return None
    return rules if isinstance(rules, list) else [rules]


def rules_for(program: Path, runner: Runner = subprocess.run) -> list[dict] | None:
    """Inbound rules for one program, any group (the ones the dialog made have none). None: Windows did not say."""
    return _rules(f"Get-NetFirewallApplicationFilter -Program {_ps(program)} -ErrorAction SilentlyContinue | Get-NetFirewallRule", runner)


def group_rules(runner: Runner = subprocess.run) -> list[dict] | None:
    return _rules(f"Get-NetFirewallRule -Group {_ps(GROUP)} -ErrorAction SilentlyContinue", runner)


def same_program(a: str, b: str | Path) -> bool:
    return str(PureWindowsPath(a)).lower() == str(PureWindowsPath(str(b))).lower()


def plan(new: Path, earlier: list[dict] | None, release: str) -> list[dict]:
    """The rules the new program gets: the earlier release's decisions, or Block for TCP and UDP on every profile."""
    decisions = []
    for rule in earlier or []:
        protocol = str(rule.get("protocol") or "Any").upper()
        key = (protocol, str(rule.get("profile") or "Any"))
        if rule.get("action") not in ("Allow", "Block") or any((d["protocol"], d["profile"]) == key for d in decisions):
            continue
        decisions.append({"protocol": protocol, "profile": key[1], "action": rule["action"], "enabled": str(rule.get("enabled", "True")) == "True"})
    source = "carried over" if decisions else "default"
    if not decisions:
        decisions = [{"protocol": protocol, "profile": "Any", "action": "Block", "enabled": True} for protocol in ("TCP", "UDP")]
    return [{**d, "program": str(new), "display": f"Waymark {release} ({d['protocol']}, {d['profile']})", "source": source} for d in decisions]


def _create_script(rule: dict) -> str:
    protocol = "" if rule["protocol"] == "ANY" else f" -Protocol {rule['protocol']}"
    return (f"New-NetFirewallRule -DisplayName {_ps(rule['display'])} -Group {_ps(GROUP)} -Direction Inbound -Program {_ps(rule['program'])}"
            f"{protocol} -Profile {_ps(rule['profile'])} -Action {rule['action']} -Enabled {'True' if rule['enabled'] else 'False'} -ErrorAction Stop | Out-Null")


def stale(rules: list[dict], exists: Callable[[str], bool]) -> list[dict]:
    """Rules of the Waymark group whose program is gone (a removed release folder). Only rules of our own group."""
    return [rule for rule in rules if rule.get("group") == GROUP and rule.get("program") and not exists(rule["program"])]


def prepare_if_windows(new_app: Path, previous_app: Path | None) -> dict | None:
    """What a desktop start calls: nothing off Windows, where there is no such firewall to ask."""
    import os
    return prepare(new_app, previous_app) if os.name == "nt" else None


def prepare(new_app: Path, previous_app: Path | None, *, runner: Runner = subprocess.run, exists: Callable[[str], bool] | None = None) -> dict:
    """Give the new release's electron.exe its inbound rules before it first starts, and remove rules of removed releases.

    Never raises: what could not be done is in the result, and the caller goes on with the upgrade.
    """
    exists = exists or (lambda path: Path(path).exists())
    new = electron_exe(new_app)
    present = rules_for(new, runner)
    if present is None:
        return {"rules": "not checked", "reason": "Windows Firewall did not answer (Get-NetFirewallRule failed); Windows may ask once when the new release starts"}
    result: dict = {}
    if present:
        result = {"rules": "present", "count": len(present)}
    else:
        earlier = rules_for(electron_exe(previous_app), runner) if previous_app else []
        wanted = plan(new, earlier, Path(new_app).name)
        ok, text = _powershell("; ".join(_create_script(rule) for rule in wanted), runner)
        if ok:
            result = {"rules": "created", "action": sorted({f"{r['protocol']} {r['profile']}: {r['action']}" for r in wanted}), "source": wanted[0]["source"]}
        else:
            denied = "denied" in text.lower() or "0x80070005" in text
            result = {"rules": "not created", "reason": ("this process is not elevated; run the update as administrator to keep Windows from asking"
                                                         if denied else f"New-NetFirewallRule failed: {text[-300:]}"),
                      "wouldBe": sorted({f"{r['protocol']} {r['profile']}: {r['action']}" for r in wanted})}
    result.update(prune(runner=runner, exists=exists))
    return result


def prune(*, runner: Runner = subprocess.run, exists: Callable[[str], bool] | None = None) -> dict:
    exists = exists or (lambda path: Path(path).exists())
    rules = group_rules(runner)
    if rules is None:
        return {"removed": "not checked"}
    gone = stale(rules, exists)
    if not gone:
        return {"removed": 0}
    ok, text = _powershell("; ".join(f"Remove-NetFirewallRule -Name {_ps(rule['name'])} -ErrorAction Stop" for rule in gone), runner)
    return {"removed": len(gone)} if ok else {"removed": 0, "removeFailed": "not elevated" if "denied" in text.lower() else text[-200:]}


UDP_QUERY = ("$found = @(Get-NetUDPEndpoint | Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') } | ForEach-Object { "
             "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $_.OwningProcess); "
             "[pscustomobject]@{ address = $_.LocalAddress; port = $_.LocalPort; pid = $_.OwningProcess; image = $p.Name; command = $p.CommandLine } } "
             "| Where-Object { $_.image -eq 'electron.exe' -or $_.image -eq 'node.exe' }); "
             "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Compress -InputObject $found)))")


def udp_listeners(runner: Runner = subprocess.run) -> list[dict] | None:
    """Non-loopback UDP sockets of Electron and Node processes, with the process type (--type=...) that holds each.

    For finding what opens them (#190): the main process (no --type) is Waymark's own code, such as the managed pool's
    resolver checks; a renderer or utility process is a page or the browser's network service.
    """
    ok, text = _powershell(UDP_QUERY, runner)
    if not ok:
        return None
    try:
        rows = json.loads(base64.b64decode(text) or b"[]")
    except ValueError:
        return None
    rows = rows if isinstance(rows, list) else [rows]
    out = []
    for row in rows:
        command = str(row.get("command") or "")
        kind = next((part.split("=", 1)[1] for part in command.split() if part.startswith("--type=")), "main")
        utility = next((part.split("=", 1)[1] for part in command.split() if part.startswith("--utility-sub-type=")), None)
        out.append({"address": row.get("address"), "port": row.get("port"), "pid": row.get("pid"), "image": row.get("image"),
                    "process": kind + (f" ({utility})" if utility else "")})
    return out


def main():
    import argparse
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=["udp", "prune"], help="udp: list non-loopback UDP sockets of Electron and Node; prune: remove rules of removed releases")
    opts = parser.parse_args()
    print(json.dumps(udp_listeners() if opts.action == "udp" else prune(), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
