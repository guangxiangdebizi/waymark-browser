"""Lets the operating system start a schedule: Windows Task Scheduler, launchd or systemd timers (#141).

An entry runs `waymark run <id> --if-due` every hour, at the schedule's minute; for a schedule that waits for files or
comes round within the hour, every few minutes. That looks at the schedule's files and ends in well under two seconds
when there is nothing to do. So days, time zones, intervals and later edits are decided in one place, and no system has
to be told them in its own words.

An entry with `"at": "sign-in"` runs once when the user signs in instead (service.py, #221). What it starts goes on after it.
"""
from __future__ import annotations

import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
from datetime import datetime, timedelta
from pathlib import Path
from xml.sax.saxutils import escape

from . import app, run_files
from .client import WaymarkError


def manifest_file() -> Path:
    return app.home() / "os-schedules.json"


def entries() -> dict[str, dict]:
    """What this command installed, by schedule ID. Only these are ever shown, replaced or removed."""
    try:
        found = json.loads(manifest_file().read_text(encoding="utf-8"))["entries"]
        return found if isinstance(found, dict) else {}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def _call(command: list[str]) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=60)
    except (OSError, subprocess.SubprocessError) as error:
        return subprocess.CompletedProcess(command, 127, "", str(error))


def _must(command: list[str]) -> None:
    done = _call(command)
    if done.returncode:
        raise WaymarkError(f"{command[0]} refused the entry (exit code {done.returncode}): {(done.stderr or done.stdout).strip()[:500]}. Nothing was installed.", code="ERROR")


def rhythm(of: dict) -> tuple[int, int]:
    """At which minute of the hour it is asked for first, and after how many minutes again. An entry or an app of an earlier version knows only the hour."""
    return of["minute"], of.get("every", 60)


class Systemd:
    """User timers. `Persistent` makes up for a time the computer was off."""
    name = "systemd"

    @staticmethod
    def folder() -> Path:
        return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd" / "user"

    @staticmethod
    def quoted(word: str) -> str:
        return '"' + word.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$") + '"'

    def units(self, entry: dict) -> dict[str, str]:
        env = "".join(f"Environment={self.quoted(f'{key}={value}')}\n" for key, value in entry["env"].items())
        if entry.get("at") == "sign-in":
            # RemainAfterExit and KillMode: systemd would otherwise end what the command started together with the command.
            return {f"{entry['label']}.service": f"[Unit]\nDescription={entry['name']}\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nKillMode=process\n{env}"
                                                 f"ExecStart={' '.join(self.quoted(word) for word in entry['command'])}\nTimeoutStartSec=infinity\n\n[Install]\nWantedBy=default.target\n"}
        minute, every = rhythm(entry)
        return {
            f"{entry['label']}.service": f"[Unit]\nDescription=Waymark: {entry['name']}\n\n[Service]\nType=oneshot\n{env}"
                                         f"ExecStart={' '.join(self.quoted(word) for word in entry['command'])}\nSuccessExitStatus=8\nTimeoutStopSec=60\n",
            f"{entry['label']}.timer": f"[Unit]\nDescription=Waymark: {entry['name']}\n\n[Timer]\nOnCalendar=*-*-* *:{minute:02d}{f'/{every}' if every < 60 else ''}:00\nPersistent=true\nAccuracySec=30s\n\n[Install]\nWantedBy=timers.target\n"}

    def install(self, entry: dict) -> list[str]:
        files = []
        for name, text in self.units(entry).items():
            path = self.folder() / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
            files.append(str(path))
        try:
            _must(["systemctl", "--user", "daemon-reload"])
            _must(["systemctl", "--user", "enable", self.unit(entry)])
            if entry.get("at") != "sign-in":
                _must(["systemctl", "--user", "restart", self.unit(entry)])
        except WaymarkError:
            for file in files:
                Path(file).unlink(missing_ok=True)
            raise
        return files

    @staticmethod
    def unit(entry: dict) -> str:
        return f"{entry['label']}.{'service' if entry.get('at') == 'sign-in' else 'timer'}"

    def remove(self, entry: dict) -> None:
        # Not --now for a sign-in entry: that would be asked while the instances it started run.
        _call(["systemctl", "--user", "disable", *([] if entry.get("at") == "sign-in" else ["--now"]), self.unit(entry)])
        for file in entry["files"]:
            Path(file).unlink(missing_ok=True)
        _call(["systemctl", "--user", "daemon-reload"])

    def present(self, entry: dict) -> bool:
        return _call(["systemctl", "--user", "is-enabled", self.unit(entry)]).returncode == 0

    def note(self) -> str | None:
        lingers = _call(["loginctl", "show-user", str(os.getuid()), "--property=Linger"]).stdout.strip().endswith("yes")
        return None if lingers else "Timers of a user run while that user is signed in. To run them after a restart without signing in: loginctl enable-linger"


class Launchd:
    """User agents. launchd makes up for a time the Mac slept; RunAtLoad asks again after it was off."""
    name = "launchd"

    @staticmethod
    def plist(entry: dict) -> dict:
        log = str(app.home() / "logs" / "run.log")
        # AbandonProcessGroup: launchd would otherwise end what the command started together with the command.
        if entry.get("at") == "sign-in":
            when = {"AbandonProcessGroup": True}
        else:
            minute, every = rhythm(entry)
            when = {"StartCalendarInterval": [{"Minute": at} for at in range(minute, 60, every)] if every < 60 else {"Minute": minute}}
        return {"Label": entry["label"], "ProgramArguments": entry["command"], **when, "RunAtLoad": True,
                "LimitLoadToSessionType": "Aqua", "StandardOutPath": log, "StandardErrorPath": log, **({"EnvironmentVariables": entry["env"]} if entry["env"] else {})}

    def install(self, entry: dict) -> list[str]:
        path = Path.home() / "Library" / "LaunchAgents" / f"{entry['label']}.plist"
        path.parent.mkdir(parents=True, exist_ok=True)
        (app.home() / "logs").mkdir(parents=True, exist_ok=True)
        path.write_bytes(plistlib.dumps(self.plist(entry)))
        _call(["launchctl", "bootout", f"gui/{os.getuid()}/{entry['label']}"])
        try:
            _must(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(path)])
        except WaymarkError:
            path.unlink(missing_ok=True)
            raise
        return [str(path)]

    def remove(self, entry: dict) -> None:
        _call(["launchctl", "bootout", f"gui/{os.getuid()}/{entry['label']}"])
        for file in entry["files"]:
            Path(file).unlink(missing_ok=True)

    def present(self, entry: dict) -> bool:
        return _call(["launchctl", "print", f"gui/{os.getuid()}/{entry['label']}"]).returncode == 0

    def note(self) -> str | None:
        return None


class TaskScheduler:
    """Tasks of the signed-in user: a browser needs their desktop, and their account opens the stored sign-ins."""
    name = "Windows Task Scheduler"

    @staticmethod
    def task(entry: dict) -> str:
        return f"\\Waymark\\{entry['label']}"

    @staticmethod
    def xml(entry: dict, now: datetime) -> str:
        if entry.get("at") == "sign-in":
            # Of this user only, which needs no administrator. The desktop and its key store need a moment first.
            trigger = f"<LogonTrigger><Enabled>true</Enabled><UserId>{escape(own_account())}</UserId><Delay>PT30S</Delay></LogonTrigger>"
            return TaskScheduler.document(entry, trigger)
        minute, every = rhythm(entry)
        first = (now - timedelta(hours=1)).replace(minute=minute, second=0)
        trigger = f"<TimeTrigger><Repetition><Interval>{'PT1H' if every == 60 else f'PT{every}M'}</Interval></Repetition><StartBoundary>{first:%Y-%m-%dT%H:%M:%S}</StartBoundary><Enabled>true</Enabled></TimeTrigger>"
        return TaskScheduler.document(entry, trigger)

    @staticmethod
    def document(entry: dict, trigger: str) -> str:
        words = subprocess.list2cmdline(entry["command"][1:])
        return ('<?xml version="1.0" encoding="UTF-16"?>\n<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">'
                f"<RegistrationInfo><Description>{escape('Waymark: ' + entry['name'])}</Description></RegistrationInfo><Triggers>{trigger}</Triggers>"
                '<Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>'
                "<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"
                "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><StartWhenAvailable>true</StartWhenAvailable><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>"
                f'<Actions Context="Author"><Exec><Command>{escape(entry["command"][0])}</Command><Arguments>{escape(words)}</Arguments></Exec></Actions></Task>\n')

    def install(self, entry: dict) -> list[str]:
        file = app.home() / "runs" / f"{entry['label']}.xml"
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(self.xml(entry, datetime.now()), encoding="utf-16")
        try:
            _must(["schtasks", "/Create", "/TN", self.task(entry), "/XML", str(file), "/F"])
        finally:
            file.unlink(missing_ok=True)
        return []

    def remove(self, entry: dict) -> None:
        _call(["schtasks", "/Delete", "/TN", self.task(entry), "/F"])

    def present(self, entry: dict) -> bool:
        return _call(["schtasks", "/Query", "/TN", self.task(entry)]).returncode == 0

    def note(self) -> str | None:
        return "It runs while you are signed in to Windows, the screen locked or not; a time that was missed is made up for."


def system():
    if os.name == "nt":
        return TaskScheduler()
    if sys.platform == "darwin":
        return Launchd()
    if shutil.which("systemctl"):
        return Systemd()
    raise WaymarkError("This Linux has no systemd, so there is no timer to install. Let your scheduler run `waymark run <schedule> --if-due --exit` every hour.", code="UNSUPPORTED")


def own_account() -> str:
    """The number Windows knows this account by. The names in the environment are not it: over SSH, USERDOMAIN is the workgroup."""
    done = _call(["whoami", "/user", "/fo", "csv", "/nh"])
    found = re.search(r"S-1-[0-9-]+", done.stdout)
    if not found:
        raise WaymarkError(f"Windows did not say which account this is: {(done.stderr or done.stdout).strip()[:300]}. Nothing was installed.", code="ERROR")
    return found.group()


def quiet_python() -> str:
    """This Python, on Windows the one without a console window."""
    python = Path(sys.executable)
    windowless = python.with_name("pythonw.exe")
    return str(windowless if os.name == "nt" and windowless.exists() else python)


def goes_along(directory: Path) -> bool:
    """Whether a run finds this app by itself. It then goes along with an upgrade to another folder, from which a path named today would keep it."""
    usual = (Path(place).expanduser() for place in (app.home() / "app", app.remembered_app_dir()) if place)
    return next((place.resolve() for place in usual if app.is_app_dir(place)), None) == directory


def build_entry(plan: dict, directory: Path, until: str | None, data: str | None, named: bool = False) -> dict:
    """`named`: the person said which app it is, and it stays that one."""
    home = {"WAYMARK_HOME": os.environ["WAYMARK_HOME"]} if os.environ.get("WAYMARK_HOME") else {}
    command = [quiet_python(), "-m", "waymark_browser", "run", plan["id"], "--if-due", "--exit", *(["--until", until] if until else []), *(["--app-dir", str(directory)] if named or not goes_along(directory) else []),
               *(["--data", str(Path(data).expanduser().resolve())] if data else []), *(["--home", home["WAYMARK_HOME"]] if home and os.name == "nt" else [])]
    extra = {key: os.environ[key] for key in ("WAYMARK_CONFIG", "PYTHONPATH") if os.environ.get(key)}
    minute, every = rhythm(plan)
    return {"schedule": plan["id"], "name": re.sub(r"\s+", " ", plan["name"]), "label": f"waymark-{plan['id'][:8]}", "minute": minute, "every": every, "command": command, "env": {} if os.name == "nt" else {**home, **extra}}


def install(target: str, app_dir: str | None, until: str | None, data: str | None) -> dict:
    from .job_run import ask_files, duration
    if until:
        duration(until)
    directory = app.find_app_dir(app_dir)
    if not directory:
        raise SystemExit("Waymark app not found. Install it with `waymark setup`, or pass --app-dir / set WAYMARK_APP_DIR.")
    plan = ask_files(directory, target, False, data).get("plan")
    if not plan:
        raise WaymarkError(f'"{target}" has no times: only a schedule can be installed. Create one with `waymark schedules create`, or in the console.', code="USAGE")
    host = system()
    entry = {**build_entry(plan, directory, until, data, named=bool(app_dir)), "system": host.name, "installed": run_files.now()}
    entry["files"] = host.install(entry)
    run_files.write_whole(manifest_file(), {"entries": {**entries(), plan["id"]: entry}})
    notes = [host.note(), None if plan["enabled"] else "The schedule is paused, so nothing runs until it is enabled."]
    return {**shown(entry, host), "notes": [note for note in notes if note]}


def refresh(plan: dict) -> None:
    """The schedule was moved to another minute since its entry was made. launchd would end this very process with the old entry."""
    known = entries()
    entry = known.get(plan["id"])
    if not entry or rhythm(entry) == rhythm(plan) or entry["system"] == Launchd.name:
        return
    entry["minute"], entry["every"] = rhythm(plan)
    try:
        system().install(entry)
        run_files.write_whole(manifest_file(), {"entries": known})
    except WaymarkError:
        pass  # the old minute asks too, only later


def let_go(schedule: str) -> bool:
    """The schedule is in the trash, so nothing needs to ask for it any more. Called by what the entry itself started."""
    known = entries()
    entry = known.pop(schedule, None)
    if not entry:
        return False
    if entry["system"] == Launchd.name:  # it would end this very process with the entry, which is gone after the next sign-in
        for file in entry["files"]:
            Path(file).unlink(missing_ok=True)
    else:
        system().remove(entry)
    run_files.write_whole(manifest_file(), {"entries": known})
    return True


def broken(entry: dict) -> str | None:
    """Why an entry that is there starts nothing. An update of Python or a virtual environment that was deleted takes away what it
    starts, and no system says so."""
    python = Path(entry["command"][0])
    return f"The entry in {entry['system']} starts {python}, which is gone." if python.is_absolute() and not python.is_file() else None


def shown(entry: dict, host) -> dict:
    minute, every = rhythm(entry)
    return {"schedule": entry["schedule"], "name": entry["name"], "system": entry["system"], "entry": entry["label"], "present": host.present(entry),
            "asks": f"every {f'hour at minute {minute}' if every == 60 else f'{every} minutes'}, and runs it when it is due", "command": entry["command"],
            **({"problem": f"{problem} Run `waymark schedules install {entry['schedule']}` again."} if (problem := broken(entry)) else {})}


def installed() -> list[dict]:
    known = entries()
    return [shown(entry, system()) for entry in known.values()] if known else []


def uninstall(target: str | None) -> list[str]:
    """One schedule by ID or name, or with None all that were installed from here."""
    known = entries()
    chosen = [entry for entry in known.values() if target is None or target in (entry["schedule"], entry["name"])]
    if target is not None and not chosen:
        raise WaymarkError(f'Nothing is installed for "{target}". See `waymark schedules installed`.', code="USAGE")
    for entry in chosen:
        system().remove(entry)
        known.pop(entry["schedule"])
        run_files.write_whole(manifest_file(), {"entries": known})
    return [entry["name"] for entry in chosen]
