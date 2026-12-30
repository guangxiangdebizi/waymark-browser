"""One stable-channel update transaction per Waymark home (#427)."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sys
import tempfile
import zipfile

from . import __version__, update_feed as feed, update_schedule as timer
from .app import install_packages
from .instance_files import write
from .verify_release import version_key

NOT_RUNNING = {"absent": "Windows has no task for the updates, or it is switched off", "stale": "the Python that the task of Windows starts was removed"}
DEFAULT_HOURS = 6  # Four checks per day, shared by every instance, not every open tab.
LONG_DAYS = 7  # An instance that no check found idle for so long will not become so by itself.


def add_parser(sub) -> None:
    parser = sub.add_parser("update", help="Check stable releases or keep managed Windows instances up to date")
    parser.add_argument("action", choices=["status", "check", "enable", "disable", "run"], default="status", nargs="?",
                        help="status is offline; check only reads release metadata; run tries one safe update")
    parser.add_argument("--hours", type=int, help=f"enable: hours between checks (default: {DEFAULT_HOURS})")
    parser.add_argument("--retry", action="store_true", help="run: retry a release held after an activation failure")
    parser.add_argument("--home", type=Path, help="the Waymark home to manage")
    parser.add_argument("--scheduled", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--include-data", action="append", type=int, metavar="PORT",
                        help="enable: also back up this registered instance's external Waymark data (repeat per port)")


def _read(path: Path) -> dict:
    try:
        data = json.loads(path.read_bytes())
        if isinstance(data, dict) and data.get("schema") == 1:
            return data
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        pass
    raise feed.UpdateError(f"Cannot read {path.name}. Check the update records before retrying.")


def _enabled(home: Path) -> bool:
    return _read(home / "updates/policy.json").get("enabled") is True


@contextmanager
def _engine(home: Path):
    """Use the installed CLI's helpers, never a path sent by a server or an arbitrary working directory."""
    bundle = Path(__file__).with_name("update-engine.zip")
    with tempfile.TemporaryDirectory(prefix="waymark-engine-") as folder:
        if bundle.is_file():
            with zipfile.ZipFile(bundle) as archive:
                archive.extractall(folder)
            root = Path(folder)
        else:
            source = Path(__file__).resolve()
            root = source.parents[3]
            if root / "cli/src/waymark_browser/auto_update.py" != source:
                raise feed.UpdateError("This CLI lacks the update engine. Reinstall the official Waymark wheel.")
        scripts = root / "scripts"
        if not (scripts / "automatic_targets.py").is_file():
            raise feed.UpdateError("The Waymark update engine is incomplete.")
        paths = sys.path.copy()
        original = os.environ.get("WAYMARK_HOME")
        try:
            os.environ["WAYMARK_HOME"] = str(home)
            sys.path.insert(0, str(scripts))
            import automatic_stage
            import automatic_targets
            import update_fleet
            yield update_fleet, automatic_targets, automatic_stage
        finally:
            sys.path[:] = paths
            if original is None:
                os.environ.pop("WAYMARK_HOME", None)
            else:
                os.environ["WAYMARK_HOME"] = original


def _time() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _step(home: Path, backend, stage, *, scheduled: bool, retry: bool) -> dict:
    path = home / "updates/status.json"
    last = _read(path)
    # This marker is written before cutover. Losing the worker must never start a reboot loop.
    held = last.get("held")
    # `waiting`: since when an instance that is behind has been busy at every check. A check that did not get to them says nothing.
    status = {"schema": 1, "started": _time(), "rows": last.get("rows", []) if held else [], "held": held,
              "port": last.get("port") if held else None, "waiting": last.get("waiting", {})}

    def save(state: str, reason: str = "") -> dict:
        status.update(state=state, reason=reason, at=_time())
        if status["rows"]:
            status["waiting"] = {str(row["port"]): status["waiting"].get(str(row["port"]), status["started"])
                                 for row in status["rows"] if row["state"] == "waiting"}
        write(path, status)
        return status

    def stopped() -> bool:
        return scheduled and not _enabled(home)

    try:
        if stopped():
            return {"state": "disabled"}
        save("checking")
        release = feed.latest()
        status["latest"] = release.version
        if version_key(release.version) < version_key(__version__):
            return save("blocked", "The installed CLI is newer than the public stable channel.")
        if held == release.tag and not retry:
            return save("held", "Last activation failed or was interrupted. Inspect the instances before update run --retry.")
        if retry:
            # The person has looked, and that counts for later passes too: an instance that is busy just now is to get it as well.
            status.update(held=None, port=None)
        if stopped():
            return save("disabled")
        rows = backend.targets(home, release.version)
        deps = [Path(row.pop("app")) for row in rows if row["state"] == "ready"]
        status["rows"] = rows
        if not rows:
            return save("blocked", "No managed instances found. Installer and standalone copies are not enrolled.")
        if deps:
            save("verifying")
            with tempfile.TemporaryDirectory(prefix="waymark-stable-") as temp:
                archive = feed.download(release, Path(temp))
                if stopped():
                    return save("disabled")
                save("staging")
                try:
                    app = stage.prepare(home, archive, deps, install_packages)
                except stage.staged_release.Refused as error:  # its own words, which name what to do
                    return save("blocked", str(error).replace(str(home), home.name))
            for index, row in enumerate(rows):
                if row["state"] != "ready":
                    continue
                if stopped():
                    return save("disabled")
                if feed.latest() != release:
                    return save("waiting", "The published release changed. Check again before switching.")
                if stopped():
                    return save("disabled")
                status.update(held=release.tag, port=row["port"])
                save("switching")
                result = backend.activate(home, row["port"], app, can_switch=lambda: not stopped())
                rows[index] = result
                if result["state"] == "failed" or (result["state"] == "blocked" and result.get("version") == release.version):
                    return save("held", "Check the running instance and its startup records before retrying.")
                status.update(held=None, port=None)
                save("checked")
        if stopped():
            return save("disabled")
        states = {row["state"] for row in rows}
        if "blocked" in states:
            return save("blocked", "Some installations need attention. See the individual results.")
        if "waiting" in states:
            return save("waiting", "Waiting for work to finish or a stopped instance to return.")
        return save("updated" if "updated" in states else "current")
    except feed.UpdateError as error:
        return save("blocked", str(error))
    except (Exception, SystemExit) as error:
        # Process output and exception text can include session URLs, environment values or launch commands.
        phase = status.get("state", "checking")
        detail = "Check dependencies and free disk space." if phase == "staging" else "Check the local installation."
        return save("held" if phase == "switching" else "blocked", f"{phase}: {type(error).__name__}. {detail}")


def left_behind(home: Path) -> str | None:
    """For `waymark doctor`: the instances that automatic updates have not found idle for a week."""
    try:
        if not _enabled(home):
            return None
        kept, now = _read(home / "updates/status.json"), datetime.now(timezone.utc)
        days = {port: (now - datetime.fromisoformat(since)).days for port, since in kept.get("waiting", {}).items()}
    except (feed.UpdateError, ValueError, TypeError, AttributeError):
        return None
    late = [f"{port} for {count} days" for port, count in sorted(days.items(), key=lambda item: -item[1]) if count >= LONG_DAYS]
    return f"{kept.get('latest', 'the new release')} waits for a moment without work: {', '.join(late)}. Close or save what is open there, then run `waymark update run`" if late else None


def _run(args, home: Path) -> dict:
    action = args.action
    policy = home / "updates/policy.json"
    if args.hours is not None and action != "enable":
        raise feed.UpdateError("--hours is for update enable.")
    if args.include_data and action != "enable":
        raise feed.UpdateError("--include-data is for update enable.")
    if (args.retry and (action != "run" or args.scheduled)) or (args.scheduled and action != "run"):
        raise feed.UpdateError("Only a manual update run can retry a held release.")
    if action == "status":
        kept, entry = _read(policy) or {"enabled": False}, timer.state(home)
        return {"cli": __version__, "policy": kept, "registered": entry == "present",
                **({"note": f"No check runs: {NOT_RUNNING[entry]}. Run `waymark update enable` again."} if kept.get("enabled") and entry in NOT_RUNNING else {}),
                "last": _read(home / "updates/status.json")}
    if action == "check":
        stable = feed.latest()
        return {"cli": __version__, "latest": stable.version, "newerThanCli": version_key(stable.version) > version_key(__version__)}
    if action == "run" and args.scheduled and not _enabled(home):
        return {"state": "disabled"}
    if not timer.WINDOWS:
        raise feed.UpdateError("Managed updates currently require Windows. Use update check for release information.")
    policy.parent.mkdir(parents=True, exist_ok=True)
    if action == "disable":
        # Even if Scheduler is unavailable or an already queued worker wakes up later, it must not check.
        write(policy, {"schema": 1, "enabled": False})
        timer.remove(home)
        return {"enabled": False}
    with _engine(home) as (fleet, backend, stage):
        try:
            lock = fleet.lock(home)
        except OSError:
            return {"state": "waiting", "reason": "Cannot take the update lock. Check for another updater or denied access."}
        with lock:
            if action == "enable":
                if not any(p.parent.name.isdecimal() and (p.parent / "launch.cmd").is_file()
                           for p in (home / "instances").glob("*/config.json")):
                    raise feed.UpdateError("No registered instance. Use waymark start --port PORT --new for a managed project.")
                feed.preflight()
                hours = DEFAULT_HOURS if args.hours is None else args.hours
                try:
                    external = backend.enroll_data(home, args.include_data or [])
                except ValueError:
                    raise feed.UpdateError("Cannot enroll external data. Check the port, paths and ownership.") from None
                timer.install(home, hours)
                write(policy, {"schema": 1, "enabled": True, "hours": hours, "external": external})
                coverage = backend.targets(home, __version__)
                return {"enabled": True, "hours": hours, "channel": "stable", "externalPorts": sorted(external),
                        "againstCli": [{key: value for key, value in row.items() if key != "app"} for row in coverage]}
            result = _step(home, backend, stage, scheduled=args.scheduled, retry=args.retry)
            if not result.get("held") and any(row["state"] == "updated" for row in result.get("rows", [])):
                fleet.old_copies.after_update(home)
            return result


def run(args) -> tuple[dict, int]:
    from .app import home
    try:
        result = _run(args, (args.home or home()).expanduser().resolve())
    except feed.UpdateError as error:
        return {"state": "blocked", "reason": str(error)}, 1
    except (OSError, ImportError, zipfile.BadZipFile) as error:
        return {"state": "blocked", "reason": f"Cannot access the update engine or records ({type(error).__name__})."}, 1
    failed = result.get("state") in {"blocked", "held"} or (args.action == "enable" and not result.get("enabled"))
    return result, int(failed)
