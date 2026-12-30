"""One update for every Waymark on this machine (#49): instances, earlier generations and Python environments, one table.

    python scripts/update_fleet.py --to <staged release>                     # what would happen, nothing changes
    python scripts/update_fleet.py --to <staged release> --apply
    python scripts/update_fleet.py --to <release> --instance 9525 --instance 9560 --venv C:\\work\\waymark\\venv --apply

Each row ends in one of three states:

    updated   the instance runs the release, the environment imports it, or a drained generation was closed
    ready     (plan only) nothing stands in the way: --apply will update it
    waiting   work is in progress there (tabs, schedules, a person's input); it is left alone, run the command again later
    blocked   it cannot be updated, and the row says why; nothing there was changed

Instances are the managed ones (~/.waymark/instances/<port>/ and the one install.json names) or those given with
--instance. A listener Waymark did not start is never touched. An instance is upgraded in place by upgrade_windows.py
(same port, same data, rehearsal first, rolled back on any loss). Earlier generations in rollout.sqlite (side-by-side
updates) are closed through their own POST /api/restart/quit once GET /api/restart lists nothing in progress and no MCP
client is registered at their port any more, and their pins are pruned; one whose listener is gone has its pins pruned at once. Each --venv gets the release's own CLI wheel.

Before anything else the release folder is compared with what the release published (staged_release.py): SHA256SUMS.txt,
build-manifest.json and every file of the archive. A missing or wrong sum refuses the whole update, a plan included.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import old_copies  # noqa: E402
import registered_clients  # noqa: E402
import rollout_windows as rollout  # noqa: E402
import staged_release  # noqa: E402
import upgrade_windows as upgrade  # noqa: E402

STATES = ("updated", "ready", "waiting", "blocked")


def managed_ports(home: Path) -> list[int]:
    """The ports of instances this machine's deployments manage: instances/<port>/ and the one install.json names."""
    ports = set()
    for path in (home / "instances").glob("*/config.json"):
        try:
            port = rollout.read(path).get("server", {}).get("port")
        except (OSError, ValueError):
            continue
        if isinstance(port, int) and path.parent.name == str(port):
            ports.add(port)
    try:
        port = rollout.read(home / "install.json").get("port")
        if isinstance(port, int):
            ports.add(port)
    except (OSError, ValueError):
        pass
    return sorted(ports)


def describe_blockers(blockers: list[dict]) -> str:
    return ", ".join(f"{item.get('count', '?')} {str(item.get('kind', 'work')).replace('_', ' ')}" for item in blockers) or "work in progress"


def instance_row(port: int, release: Path, apply: bool, *, make=upgrade.Upgrade) -> dict:
    """Plan, and with apply do, the in-place upgrade of one instance; never with work in progress."""
    target = f"instance :{port}"
    job = make(port, release)
    try:
        plan = job.plan()
    except RuntimeError as error:
        text = str(error)
        if "already runs" in text:
            return {"target": target, "state": "updated", "detail": text}
        return {"target": target, "state": "blocked", "detail": text}
    if plan["blockers"]:
        return {"target": target, "state": "waiting", "detail": f"{plan['from']} keeps running: {describe_blockers(plan['blockers'])}"}
    if not apply:
        return {"target": target, "state": "ready", "detail": f"would go from {plan['from']} to {plan['to']} ({plan['mode']})"}
    try:
        done = job.apply()
    except RuntimeError as error:
        return {"target": target, "state": "blocked", "detail": str(error)}
    return {"target": target, "state": "updated", "detail": f"{done['from']} -> {done['to']}, down {done['downSeconds']} s"}


def generation_rows(home: Path, apply: bool, *, call=upgrade.call, retire=None, gone=upgrade.process_gone, wait=upgrade.wait_for, clients=registered_clients.at) -> list[dict]:
    """Earlier side-by-side generations still pinned in rollout.sqlite: close each once it is drained, prune its pins."""
    ledger = home / "rollout.sqlite"
    if not ledger.is_file():
        return []
    from waymark_browser import routing
    retire = retire or (lambda port: routing.retire(home, port))
    current, pins = rollout.ports(home)
    rows = []
    for port, count in sorted(pins.items()):
        if port == current:
            continue
        target = f"generation :{port}"
        status, info = call(port, "GET", "/api/restart")
        who = clients(home, port)
        move = registered_clients.move_command(port, current)
        if status == 0:
            rows.append({"target": target, "state": "updated" if apply else "ready", "detail": f"listener gone; {retire(port) if apply else count} pin(s) {'pruned' if apply else 'to prune'}"
                         + (f"; {who} still registered there: {move}" if who else "")})
            continue
        if status != 200:
            rows.append({"target": target, "state": "blocked", "detail": f"GET /api/restart answered HTTP {status}; an instance from before 0.29 is closed by hand"})
            continue
        if info.get("blockers"):
            rows.append({"target": target, "state": "waiting", "detail": f"{count} session(s) still pinned: {describe_blockers(info['blockers'])}"})
            continue
        if who:  # closed now, it would leave them an address where nobody answers
            rows.append({"target": target, "state": "waiting", "detail": f"drained, but {who} still registered at this port. Move them, restart them, then run this again: {move}"})
            continue
        if not info.get("canQuit"):
            rows.append({"target": target, "state": "blocked", "detail": "this instance cannot close itself; quit it from its window"})
            continue
        if not apply:
            rows.append({"target": target, "state": "ready", "detail": f"drained; would close it and prune {count} pin(s)"})
            continue
        pid = call(port, "GET", "/health")[1].get("pid")
        status, body = call(port, "POST", "/api/restart/quit", {"force": False})
        if status != 200:
            rows.append({"target": target, "state": "waiting", "detail": f"refused to close: {describe_blockers(body.get('blockers') or [])}"})
            continue
        try:
            wait(lambda: (gone(pid) if pid else True) and call(port, "GET", "/health", timeout=2)[0] == 0, 60, f"port {port} is still in use")
        except RuntimeError as error:
            rows.append({"target": target, "state": "blocked", "detail": f"closed but {error}; its pins are kept"})
            continue
        rows.append({"target": target, "state": "updated", "detail": f"closed after its work finished; {retire(port)} pin(s) pruned"})
    return rows


def venv_python(path: Path) -> Path:
    """The interpreter of a virtual environment folder, or the path itself when it names an interpreter."""
    if path.is_file():
        return path
    for candidate in (path / "Scripts" / "python.exe", path / "bin" / "python"):
        if candidate.is_file():
            return candidate
    return path / ("Scripts/python.exe" if os.name == "nt" else "bin/python")


def venv_row(path: Path, release: Path, apply: bool, *, runner=rollout.run) -> dict:
    """Give one Python environment the release's own CLI wheel, and check that it imports that version."""
    target = f"venv {path}"
    version = rollout.read(release / "package.json")["version"]
    python = venv_python(path)
    if not python.is_file():
        return {"target": target, "state": "blocked", "detail": f"no Python interpreter in {path}"}
    check = [str(python), "-c", "import waymark_browser as w; print(w.__version__)"]
    try:
        before = runner(check, release)
    except (OSError, subprocess.SubprocessError):
        before = None
    if before == version:
        return {"target": target, "state": "updated", "detail": f"already {version}"}
    wheel = rollout.find_bundled_wheel(release, version)
    if wheel is None:
        return {"target": target, "state": "blocked", "detail": f"the release has no CLI wheel for {version} in cli/dist"}
    if not apply:
        return {"target": target, "state": "ready", "detail": f"would install {wheel.name} (now {before or 'not installed'})"}
    try:
        rollout.install_bundled_wheel(wheel, release, python_exe=str(python), runner=runner)
        after = runner(check, release)
    except (OSError, subprocess.SubprocessError) as error:
        return {"target": target, "state": "blocked", "detail": f"pip failed: {error}"}
    if after != version:
        return {"target": target, "state": "blocked", "detail": f"installed, but it imports {after}"}
    return {"target": target, "state": "updated", "detail": f"{before or 'none'} -> {version}"}


def table(rows: list[dict]) -> str:
    width = max([len("target")] + [len(row["target"]) for row in rows])
    lines = [f"{'target'.ljust(width)}  state    detail"]
    for row in rows:
        lines.append(f"{row['target'].ljust(width)}  {row['state'].ljust(7)}  {row['detail']}")
    counts = {state: sum(row["state"] == state for row in rows) for state in STATES}
    lines.append(", ".join(f"{counts[state]} {state}" for state in STATES if counts[state] or state != "ready") + (" (plan only: run with --apply)" if counts["ready"] else ""))
    return "\n".join(lines)


def update(home: Path, release: Path, *, instances: list[int] | None, venvs: list[Path], apply: bool, generations: bool = True) -> list[dict]:
    # The release's own CLI package reads and writes the routing ledger, as rollout_windows.py does.
    sys.path.insert(0, str(release / "cli" / "src"))
    rows = [instance_row(port, release, apply) for port in (instances or managed_ports(home))]
    if generations:
        rows += generation_rows(home, apply)
    rows += [venv_row(path, release, apply) for path in venvs]
    return rows


def lock(home: Path):
    """The deployment lock every Waymark updater takes, so two updates never run at once."""
    handle = (home / "update.lock").open("a+b")
    handle.seek(0)
    try:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise
    return handle


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--to", type=Path, required=True, help="staged release folder (rollout_windows.py stage)")
    parser.add_argument("--instance", type=int, action="append", help="a port to update (repeatable; default: every managed instance)")
    parser.add_argument("--venv", type=Path, action="append", default=[], help="a Python environment to give the release's CLI (repeatable)")
    parser.add_argument("--no-generations", action="store_true", help="leave earlier side-by-side generations as they are")
    parser.add_argument("--apply", action="store_true", help="do it; without this only the plan is shown")
    parser.add_argument("--json", action="store_true")
    staged_release.add_options(parser)
    opts = parser.parse_args()
    verified = staged_release.require(opts.to.resolve(), opts)
    home = Path.home() / ".waymark"
    home.mkdir(exist_ok=True)
    try:
        held = lock(home)
    except OSError:
        raise SystemExit("Another Waymark update is running; nothing was changed.") from None
    with held:
        started = time.monotonic()
        rows = update(home, opts.to.resolve(), instances=opts.instance, venvs=opts.venv, apply=opts.apply, generations=not opts.no_generations)
        notes = registered_clients.stranded(home)
        gone = old_copies.after_update(home) if opts.apply and all(row["state"] == "updated" for row in rows) else None
    print(json.dumps({"release": verified, "rows": rows, "clients": notes, **({"tidied": gone} if gone else {}), "seconds": round(time.monotonic() - started, 1)}, indent=2, ensure_ascii=False) if opts.json else "\n".join([table(rows), *notes]))
    raise SystemExit(1 if any(row["state"] == "blocked" for row in rows) else 0)


if __name__ == "__main__":
    main()
