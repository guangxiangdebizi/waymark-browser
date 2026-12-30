"""Starts the Waymarks of this computer again after it restarted (#221): `waymark service install|status|remove`.

One entry of the operating system runs `waymark service start` when the user signs in. That starts the instances named at
`install`, one after another, and leaves alone what already runs. An instance that had to be started three times within an
hour is not started again: whatever ends it, or the computer, would only be repeated. Each Waymark says itself how long
it was gone and what it missed (src/core/downtime.ts).
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import shlex
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import app, installed_apps, instances, os_schedules, run_files
from .client import Client, WaymarkError

LABEL = "waymark-start"
STARTS, WITHIN = 3, 3600
READY_SECONDS = 180
IS_WINDOWS = os.name == "nt"


def file() -> Path:
    return app.home() / "service.json"


def read() -> dict:
    try:
        found = json.loads(file().read_text(encoding="utf-8"))
        return found if isinstance(found, dict) else {}
    except (OSError, ValueError):
        return {}


def launch_script(port: int) -> Path:
    """What scripts/upgrade_windows.py keeps pointing at the release the instance runs."""
    return app.home() / "instances" / str(port) / ("launch.cmd" if IS_WINDOWS else "launch.sh")


def release_of(script: Path) -> Path | None:
    """The folder of the release that a start script runs: where it goes first (instance_files.py, project_instances.py)."""
    try:
        found = re.search(r'^cd /d "(.+)"\s*$' if IS_WINDOWS else r"^cd (.+)$", script.read_text(encoding="utf-8"), re.MULTILINE)
        return Path(found[1].replace("%%", "%") if IS_WINDOWS else shlex.split(found[1])[0]) if found else None
    except (OSError, ValueError):
        return None


def own_configuration(port: int) -> tuple[Path | None, Path] | None:
    """The release and the configuration file of the instance at this port, if it has a configuration of its own."""
    script = launch_script(port)
    if (script.parent / "config.json").is_file():
        return release_of(script), script.parent / "config.json"
    for name in installed_apps.names():
        found = installed_apps.resolve(name)
        if found and found[0] == port:
            return found[2], installed_apps.folders(name)[1] / "config.json"
    return None


def command_of(script: Path) -> list[str]:
    if not IS_WINDOWS:
        return ["/bin/sh", str(script)]
    # To be run in the script's own folder, and named from there: cmd takes a path with & or a bracket apart.
    return [os.environ.get("ComSpec", "cmd.exe"), "/d", "/c", f".\\{script.name}"]


def known() -> list[dict]:
    """The instances of this user: those with a start script of their own, and the one `waymark start` runs."""
    scripts = (app.home() / "instances").glob("*/" + launch_script(0).name)
    found = [{"port": port} for port in sorted(int(path.parent.name) for path in scripts if path.parent.name.isdigit())]
    if IS_WINDOWS:
        for target in installed_apps.targets():
            if not any(row["port"] == target["port"] for row in found):
                found.append(target)
    state = app.read_state()
    if state.get("app_dir"):
        with contextlib.suppress(ValueError):
            port = urlsplit(state.get("url") or "").port
            if port and not any(item["port"] == port for item in found):
                found.append({"port": port, "app_dir": state["app_dir"]})
    return found


def version_at(port: int) -> str | None:
    info = Client(f"http://127.0.0.1:{port}", timeout=5).probe_health()
    return str(info.get("version") or "unknown") if info else None


def start_one(target: dict, *, env: dict | None = None, seconds: float = READY_SECONDS) -> None:
    """Returns once it answers; raises with the reason when it does not. `env`: what an instance is given beside its own script."""
    port = target["port"]
    if instances.await_update(app.home(), port, seconds):
        return
    if target.get("app_dir"):
        with contextlib.redirect_stdout(io.StringIO()):
            app.start(target["app_dir"], port, False, READY_SECONDS, None, attended=False)
        return
    script = launch_script(port)
    if not target.get("installed") and not script.is_file():
        raise WaymarkError(f"{script} is gone, so this instance cannot be started. Run `waymark service install` again.", code="ERROR")
    if env is None:
        env = {key: value for key, value in os.environ.items() if not app.FOREIGN.match(key)}
    command, cwd = command_of(script), script.parent
    if target.get("installed"):
        command, cwd = installed_apps.launch(target)
        env = dict(env, WAYMARK_START_WINDOW="none", WAYMARK_ROLLOUT_BACKGROUND="1")
    options = {"cwd": cwd, "env": env, "stdin": subprocess.DEVNULL, "stdout": subprocess.DEVNULL, "stderr": subprocess.DEVNULL, "close_fds": True}
    flags = 0x08000000 | 0x00000200  # no window, a group of its own
    try:
        process = (subprocess.Popen(command, **options, creationflags=flags | 0x01000000) if IS_WINDOWS
                   else subprocess.Popen(command, **options, start_new_session=True))
    except OSError:
        if not IS_WINDOWS:
            raise
        process = subprocess.Popen(command, **options, creationflags=flags)
    deadline = time.monotonic() + seconds
    while not version_at(port):
        if process.poll() is not None:
            raise WaymarkError(f"It ended at once (code {process.returncode}). See {script.parent / 'startup.log'}.", code="ERROR")
        if time.monotonic() > deadline:
            raise WaymarkError(f"It did not answer within {seconds:.0f} seconds. See {script.parent / 'startup.log'}.", code="ERROR")
        time.sleep(1)


def start_all(*, now=time.time, starter=start_one, version=version_at) -> list[dict]:
    """What the entry runs. One after another: several browsers starting at once are what a computer that just came up can least bear."""
    lock = run_files.Lock(app.home() / "service.lock")
    if not lock.take():
        raise WaymarkError("The instances are being started already.", code="BUSY")
    try:
        results = []
        for target in read().get("targets", []):
            port, at = target["port"], now()
            running = version(port)
            if running:
                results.append({"port": port, "state": "running", "version": running})
                continue
            starts = [t for t in read().get("starts", {}).get(str(port), []) if at - WITHIN < t <= at]
            if len(starts) >= STARTS:
                results.append({"port": port, "state": "held", "reason": f"It was started {len(starts)} times within an hour and did not stay. Look at why, then run `waymark service start`."})
                continue
            # Written before the start: one that takes the computer down with it counts as well.
            remember(starts={**read().get("starts", {}), str(port): [*starts, at]})
            try:
                starter(target)
                results.append({"port": port, "state": "started", "version": version(port)})
            except (WaymarkError, SystemExit, OSError, subprocess.SubprocessError) as error:
                results.append({"port": port, "state": "failed", "reason": str(error)})
        remember(last={"at": run_files.now(), "results": results})
        return results
    finally:
        lock.free()


def remember(**changes) -> None:
    run_files.write_whole(file(), {**read(), **changes})


def install(ports: list[int] | None) -> dict:
    found = known()
    missing = [port for port in ports or [] if not any(item["port"] == port for item in found)]
    if missing:
        raise WaymarkError(f"No instance is known at {', '.join(map(str, missing))}. Known: {', '.join(str(item['port']) for item in found) or 'none'}.", code="USAGE")
    targets = [item for item in found if not ports or item["port"] in ports]
    if not targets:
        raise WaymarkError("There is nothing to start: no instance was started with `waymark start`" + (" or made by scripts/upgrade_windows.py." if IS_WINDOWS else "."), code="USAGE")
    host = os_schedules.system()
    home = os.environ.get("WAYMARK_HOME")
    entry = {"label": LABEL, "name": "Start Waymark after a sign-in", "at": "sign-in", "env": {"WAYMARK_HOME": home} if home else {},
             "command": [os_schedules.quiet_python(), "-m", "waymark_browser", "service", "start", *(["--home", home] if home else [])], "system": host.name}
    before = read()
    # The list first: launchd runs a new entry at once.
    remember(targets=targets, entry=entry, starts={})
    try:
        entry["files"] = host.install(entry)
    except WaymarkError:
        # An entry of an earlier install is there still, such as one an administrator made, and starts what is listed here.
        remember(targets=before.get("targets", []), entry=before.get("entry"), starts=before.get("starts", {}))
        raise
    remember(entry=entry)
    return status()


def status(*, version=version_at) -> dict:
    kept = read()
    entry, targets = kept.get("entry"), kept.get("targets", [])
    host = os_schedules.system() if entry else None
    present = bool(entry) and host.present({"files": [], **entry})
    rows = [{"port": item["port"], "running": version(item["port"]), **({"name": item["installed"]} if item.get("installed") else {})} for item in targets]
    left_out = [item["port"] for item in known() if not any(item["port"] == other["port"] for other in targets)]
    notes = []
    if entry and not present:
        notes.append(f"The entry in {entry['system']} is gone. Run `waymark service install` again.")
    if present and (why := os_schedules.broken(entry)):
        notes.append(f"{why} Run `waymark service install` again.")
    if present and (note := host.note()):
        notes.append(re.sub(r"^It runs while.*", "It runs when you sign in to Windows; stored sign-ins open only for a signed-in user.", note).replace("Timers of a user run", "Entries of a user run"))
    if entry and left_out:
        notes.append(f"Not started: {', '.join(map(str, left_out))}. `waymark service install` takes all of them.")
    return {"installed": present, "system": entry["system"] if entry else None, "instances": rows, "available": left_out, "last": kept.get("last"), "notes": notes}


def remove() -> dict:
    entry = read().get("entry")
    if entry:
        host = os_schedules.system()
        host.remove({"files": [], **entry})
        if host.present({"files": [], **entry}):
            raise WaymarkError(f"{entry['system']} still has the entry {entry['label']}. Nothing else was changed.", code="ERROR")
    file().unlink(missing_ok=True)
    return {"removed": bool(entry)}


def problem() -> str | None:
    """For `waymark doctor`: an entry that starts nothing, or an instance that the last start left down and that is down still."""
    entry = read().get("entry")
    if entry and (why := os_schedules.broken(entry)):
        return f"{why} Run `waymark service install` again"
    down = [item for item in (read().get("last") or {}).get("results", []) if item["state"] in ("held", "failed") and not version_at(item["port"])]
    return "; ".join(f"{item['port']}: {item['reason']}" for item in down) or None


def add_service_parser(sub) -> None:
    parser = sub.add_parser("service", help="start Waymark again after the computer restarted")
    actions = parser.add_subparsers(dest="operation", required=True)
    install_parser = actions.add_parser("install", help="start the instances of this computer whenever you sign in")
    install_parser.add_argument("--port", type=int, action="append", help="only this one (repeatable; default: all)")
    actions.add_parser("status", help="which instances are started, whether they run, and how the last start went")
    start_parser = actions.add_parser("start", help="what the entry runs: start those that are not running")
    start_parser.add_argument("--home", help="Waymark's folder, when WAYMARK_HOME is not set where this runs")
    actions.add_parser("remove", help="remove the entry; running instances stay")


def run(args) -> tuple[dict | list, int]:
    if args.operation == "start":
        if args.home:
            os.environ["WAYMARK_HOME"] = args.home
        if not read().get("targets"):
            raise WaymarkError("Nothing is set up to be started. Run `waymark service install`.", code="USAGE")
        results = start_all()
        return {"instances": results}, int(any(item["state"] in ("held", "failed") for item in results))
    return {"install": lambda: install(args.port), "status": status, "remove": remove}[args.operation](), 0
