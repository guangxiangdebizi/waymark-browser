"""Upgrade one running Windows instance in place: same port, same data, new release (#131).

    python scripts/upgrade_windows.py --port 9563 --to <release folder>            # show what would happen
    python scripts/upgrade_windows.py --port 9563 --to <release folder> --apply

The release folder is one `rollout_windows.py stage` prepared; it has to be what the release published (staged_release.py). Code lives in releases/, data in instances/<port>/:

    ~/.waymark/instances/<port>/config.json   settings with absolute paths
    ~/.waymark/instances/<port>/launch.cmd    starts whichever release the instance runs; point shortcuts and tasks here
    ~/.waymark/instances/<port>/data/         sign-ins, personas, schedules, tasks, audit
    ~/.waymark/instances/<port>/backups/      a copy without caches, made before each upgrade
    ~/.waymark/install.json                   which release `waymark start` and `waymark run` start (start_record.py)

The steps: start the new release once with empty data on a spare port, refuse while work is in progress, close cleanly,
back up, move data that still sits in the old release, start the new release, and compare: schedules, profiles, and the
number of everything Waymark keeps (cookies of each profile, proxies, tokens, skills, scripts...). If any step fails or
anything is missing, the data goes back as it was and the old release starts again.

Settings the instance had only as environment variables (WAYMARK_KEY_BACKEND, WAYMARK_PYTHON, ...) are read from the running
process and written into its config.json under "environment", so they hold however it is started from then on (#208).

Browsers that can stay open do (#142): their pages, typed text and sign-ins that live in memory are still there afterwards.
The result lists each one as handed_over, or as restarted with the reason. An instance whose config file lives outside its release (--config) keeps its own data folders.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path, PureWindowsPath
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent))
import old_copies  # noqa: E402
import registered_clients  # noqa: E402
import rollout_windows as rollout  # noqa: E402
import staged_release  # noqa: E402
import start_record  # noqa: E402
import windows_firewall  # noqa: E402
import windows_process  # noqa: E402

LOCAL = {"X-Waymark-Local-Settings": "1", "Content-Type": "application/json"}
# The app's own list (src/core/state/profileCaches.ts says what each kind means). This copy is put back when an upgrade is
# undone, so what sites keep for use without a network stays in it.
CACHES = tuple(name for kind in ("cache", "lock") for name in rollout.read(
    Path(__file__).resolve().parents[1] / "src" / "core" / "state" / "profileCaches.json")[kind])
# The settings that belong to an instance and may be environment variables (src/core/instanceEnvironment.ts).
INSTANCE_SETTINGS = tuple(rollout.read(Path(__file__).resolve().parents[1] / "src" / "core" / "instanceEnvironment.json")["instance"])
# A rehearsal runs with empty data: it must not ask us for a token, nor write one among the real ones.
NOT_REHEARSED = ("ACCESS_MODE", "HOME")
COOKIE_FLUSH_SECONDS = 35
# How long the browsers wait for the new release: the backup and a slow first start lie in between. After that they close.
HANDOVER_SECONDS = 300
# What the old release leaves for the new one (src/core/state/handoverRecord.ts). It is good for one use and belongs in no backup.
BROWSER_RECORD, HANDOVER_RECORDS = "waymark-browser-handover.json", ("waymark-browser-handover.json", "waymark-handover.json")
# What a release leaves for the next one when its window is on the desktop (src/app/windowPresence.ts).
WINDOW_WORD = "waymark-window.json"
DATA_LOCK = "waymark-userdata.lock"  # src/core/userDataLock.ts
PACKS = "site-packs"  # src/core/plaza/builtinPacks.ts
TRIAL_LOG = "rehearsal.log"  # beside startup.log: of the last release that did not start here
require = rollout.require
extended = rollout.release_prune.long_path


def token_header(port):
    """An instance that requires tokens keeps its own in a file only this user reads (src/core/auth/masterToken.ts)."""
    try:
        home = Path(os.environ.get("WAYMARK_HOME") or Path.home() / ".waymark")
        return {"Authorization": "Bearer " + (home / "access" / f"{port}.token").read_text("utf-8").strip()}
    except OSError:
        return {}


def call(port, method, path, body=None, timeout=30):
    """(HTTP status, JSON body); status 0 when nobody listens."""
    try:
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)) as conn:
            conn.request(method, path, json.dumps(body) if body is not None else None, {**LOCAL, **token_header(port)})
            answer = conn.getresponse()
            raw = answer.read()
            return answer.status, json.loads(raw) if raw[:1] in (b"{", b"[") else {}
    except (OSError, http.client.HTTPException):
        return 0, {}


# The most that one look counts for in a wait. A computer that slept meanwhile gave nobody the time to start or to close.
LOOK_SECONDS = 10


def wait_for(check, seconds, message):
    while True:
        began = time.monotonic()
        result = check()
        if result:
            return result
        require(seconds > 0, message)
        time.sleep(0.5)
        seconds -= min(time.monotonic() - began, LOOK_SECONDS)


def process_gone(pid):
    out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"], capture_output=True)
    return f'"{pid}"'.encode() not in out.stdout  # bytes: "no such task" comes in the system language and code page


def instance_settings(variables: dict) -> dict:
    """{name: value} of what belongs to the instance among the variables of its process, whichever prefix it was set with."""
    pairs = ((name, variables.get(f"WAYMARK_{name}", variables.get(f"AGENT_BROWSER_{name}"))) for name in INSTANCE_SETTINGS)
    return {name: value for name, value in pairs if value}


def snapshot(port):
    """What must be the same after the upgrade: schedules (with their next run), profiles, and the use of stored secrets."""
    status, body = call(port, "GET", "/api/schedules")
    require(status in (200, 404), f"Cannot read schedules on {port} (HTTP {status})")
    # 404: a release from before schedules (0.21) has none to lose. Any other answer is a failure to read them.
    # A paused schedule has no next run, and the server leaves nextAt out (#281). Sorted by id alone: None has no order.
    schedules = sorted(((item["id"], item["name"], item["enabled"], item.get("nextAt")) for item in body["items"]), key=lambda row: row[0]) if status == 200 else []
    status, body = call(port, "GET", "/api/settings")
    require(status == 200, f"Cannot read settings on {port} (HTTP {status})")
    names = sorted(item["name"] for item in body.get("profiles", []))
    # A release may refuse an identity an earlier one made (0.27 did): the profile is listed but cannot open.
    refused = [name for name in names if call(port, "GET", "/api/profiles?profile=" + quote(name))[1].get("personaValid") is False]
    status, secrets = call(port, "GET", "/api/secrets")  # from 0.32
    return {"schedules": schedules, "profiles": names, "refused": refused, "secrets": {key: secrets.get(key) for key in ("state", "backend")} if status == 200 else None}


def missing(before, after, now_ms=None):
    """What an upgrade lost. A run that fell due during the restart moves nextAt forward; that is not a loss."""
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    current = {row[0]: row for row in after["schedules"]}
    lost = []
    for row in before["schedules"]:
        new = current.get(row[0])
        due = isinstance(row[3], str) and (rollout._parse_started_at(row[3]) or 0) * 1000 <= now_ms
        if new is None or new[:3] != row[:3] or (new[3] != row[3] and not due):
            lost.append(f"schedule {row[1]!r}")
    lost += [f"profile {name!r}" for name in before["profiles"] if name not in after["profiles"]]
    had, has = before.get("secrets"), after.get("secrets")
    if had and has and had["state"] == "ready" and had != has:
        lost.append(f"the use of stored secrets (key store {had['backend']} -> {has['backend']}, {has['state']})")
    return lost + [f"a usable identity for profile {name!r}" for name in after["refused"] if name not in before["refused"]]


def find_config(app: Path, port: int) -> Path:
    """The config a managed release was started with: the rollout file naming this port."""
    found = [path for path in sorted(app.glob("rollout*.json")) if rollout.read(path).get("server", {}).get("port") == port]
    require(len(found) == 1, f"Expected one rollout*.json for port {port} in {app}, found {len(found)}; pass --config")
    return found[0]


def names_desktop(config: dict) -> bool:
    """Whether the config is the desktop's: its settings file is the one kept apart from the server's."""
    return "electron" in Path(str(config.get("settingsFile", "")).replace("\\", "/")).name


def runs_desktop(reported, facts: dict, config: dict) -> bool:
    """Which entry point the instance runs. The API says so from 0.23; before that the process does, then the config."""
    if reported in ("desktop", "server"):
        return reported == "desktop"
    hosted = windows_process.desktop_process(facts)
    return names_desktop(config) if hosted is None else hosted


def absolute(config: dict, base: Path) -> dict:
    """The config with every data path absolute, defaults included, so the working directory no longer matters."""
    config = json.loads(json.dumps(config))
    prefix = "electron-" if names_desktop(config) else ""
    browser, audit = config.setdefault("browser", {}), config.setdefault("audit", {})
    config["settingsFile"] = str(base / config.get("settingsFile", f"data/{prefix}settings.json"))
    browser["userDataDir"] = str(base / browser.get("userDataDir", f"data/{prefix}profile"))
    audit["directory"] = str(base / audit.get("directory", f"data/{prefix}audit"))
    config["taskDirectory"] = str(base / config.get("taskDirectory", str(Path(audit["directory"]).parent / "tasks")))
    if "directory" in config.get("downloads", {}):
        config["downloads"]["directory"] = str(base / config["downloads"]["directory"])
    return config


NOT_COPIED = shutil.ignore_patterns(*CACHES, *HANDOVER_RECORDS)


def copied_bytes(data: Path) -> int:
    """How much `copy_data` would write."""
    total = 0
    for folder, folders, files in os.walk(extended(data)):
        out = NOT_COPIED(folder, [*folders, *files])
        folders[:] = [name for name in folders if name not in out]
        for name in files:
            if name not in out:
                with contextlib.suppress(OSError):
                    total += os.lstat(os.path.join(folder, name)).st_size
    return total


def copy_data(data: Path, backup: Path) -> None:
    """The instance's data without its caches. A browser that stays open holds some of its files; those are left out."""
    held = [extended(record.parent) for record in data.rglob(BROWSER_RECORD)]
    try:
        shutil.copytree(extended(data), extended(backup), ignore=NOT_COPIED)
    except shutil.Error as error:
        lost = [row for row in error.args[0] if not any(Path(row[0]).is_relative_to(folder) for folder in held)]
        require(not lost, f"Cannot back up {len(lost)} files, the first one: {lost and lost[0][0]} ({lost and lost[0][2]})")


def repoint(config: dict, old: Path, new: Path) -> dict:
    """The config with every path under `old` moved under `new`."""
    def walk(value):
        if isinstance(value, dict):
            return {key: walk(item) for key, item in value.items()}
        if isinstance(value, list):
            return [walk(item) for item in value]
        if isinstance(value, str) and Path(value).is_absolute() and Path(value).is_relative_to(old):
            return str(new / Path(value).relative_to(old))
        return value
    return walk(config)


def keep_identity(config: dict) -> None:
    """Write the instance id next to the profile before its path changes, so the schedule store is found again.

    Before ids, the store was named after a hash of the path (src/core/instanceId.ts). When that name is not there, a
    single store can only be this instance's own.
    """
    profile = Path(config["browser"]["userDataDir"])
    stores = {path.stem.removeprefix("schedules-") for path in Path(config["taskDirectory"]).glob("schedules-*.sqlite")}
    if (profile / "waymark-instance.json").exists() or not stores:
        return
    scope = hashlib.sha256(str(profile).encode()).hexdigest()[:24]
    require(scope in stores or len(stores) == 1, f"{len(stores)} schedule stores in {config['taskDirectory']}; cannot tell which one is in use")
    rollout.write(profile / "waymark-instance.json", {"version": 1, "id": scope if scope in stores else stores.pop()})


def less(before, after):
    """What the new release found less of when it started (src/core/state/inventory.ts). Unreadable numbers say nothing."""
    now = {item["id"]: item for item in after["items"]}
    lost = []
    for old in before["items"]:
        new = now.get(old["id"])
        if old["keep"] != "must" or new is None:
            continue
        pairs = [(old["title"], old["counts"], new["counts"])] if "profiles" not in old else \
            [(f"{old['title']} of {name}", counts, new["profiles"].get(name, {})) for name, counts in old["profiles"].items()]
        if old["files"] and not new["files"]:
            lost.append(f"{old['title']}: gone")
        for label, had, has in pairs:
            for name, count in had.items():
                left = has.get(name, None if "unreadable" in has else 0)
                if count is not None and left is not None and left < count:
                    lost.append(f"{label}: {name} {count} -> {left}")
    return lost


def keep_packs(old: Path, new: Path) -> None:
    """Site packs that somebody put beside the program (docs/windows-installer.md) go along. A release with packs of its own knows better."""
    if (old / PACKS).is_dir() and not (new / PACKS).exists():
        with tempfile.TemporaryDirectory(prefix=".packs-", dir=new) as folder:
            shutil.copytree(old / PACKS, Path(folder) / PACKS)
            (Path(folder) / PACKS).rename(new / PACKS)


class Upgrade:
    def __init__(self, port, app, config=None, *, home=None, force=False, allow_downgrade=False, launcher=rollout.launch_detached,
                 describe=windows_process.describe, environment=windows_process.environment, running=windows_process.running,
                 elevated=windows_process.elevated, python_exe=sys.executable, manage_firewall=True):
        self.port, self.app, self.force, self.launcher = port, Path(app).resolve(), force, launcher
        self.allow_downgrade, self.describe, self.environment, self.running, self.elevated = allow_downgrade, describe, environment, running, elevated
        self.home, self.python_exe = home or Path(os.environ.get("WAYMARK_HOME") or Path.home() / ".waymark"), python_exe
        self.root = self.home / "instances" / str(port)
        self.given = Path(config).resolve() if config else None
        self.launched = "not reached"
        self.settings = {}  # what the instance has as environment variables
        self.proxies = None  # the exit it was started with, as variables; None: not known
        self.firewall = None  # what was done about Windows Firewall rules for the new release (#190)
        self.manage_firewall = manage_firewall
        self.browsers, self.handover = [], False
        self.user = None  # another signed-in account the instance belongs to; the new release has to run as it too
        self.account = None  # whom Task Scheduler starts it as, when a plain start would give it another account or other rights
        self.window = False  # it has a window on the desktop and cannot leave word of it
        self.hung = False  # it closed its data and its port and then did not end by itself

    def plan(self):
        status, health = call(self.port, "GET", "/health")
        require(status == 200 and health.get("ok"), f"No ready Waymark on port {self.port}")
        self.old, self.pid, self.before = Path(health["appDir"]).resolve(), health["pid"], health["version"]
        self.version = rollout.read(self.app / "package.json")["version"]
        require(self.old != self.app, f"Port {self.port} already runs {self.version} from {self.app}")
        rollout.verify_release.refuse_downgrade(self.before, self.version, self.allow_downgrade)
        require((self.app / "dist/index.js").is_file() and (self.app / "node_modules").is_dir(), f"{self.app} is not a staged release")
        own = self.root / "config.json"
        self.source = self.given or (own if own.is_file() else find_config(self.old, self.port))
        self.config = absolute(rollout.read(self.source), self.old)
        require(self.config.get("server", {}).get("port") == self.port, f"{self.source} is not the config of port {self.port}")
        self.unread = self.take_settings()
        data = Path(self.config["browser"]["userDataDir"]).parent
        # Data moves only out of a release folder; a folder the owner chose stays where it is.
        inside = data.is_relative_to(self.home / "releases")
        require(not inside or data.name == "data", f"Unexpected data folder {data}")
        self.move = (data, self.root / "data") if inside else None
        require(not self.move or not self.move[1].exists(), f"{self.root / 'data'} already exists")
        status, restart = call(self.port, "GET", "/api/restart")
        self.clean = status == 200 and restart.get("canQuit", False)
        facts = self.describe(self.pid)
        self.desktop = runs_desktop(call(self.port, "GET", "/api/settings")[1].get("mode"), facts, self.config)
        self.user = windows_process.foreign_owner(facts)
        # From an administrator's terminal the release would get rights that the instance never had, and keep them (#475).
        self.account = self.user or (facts.get("me") if self.elevated() and self.elevated(self.pid) is False else None)
        # Before 0.39 the window was there at all times, and nothing answers this (#338). Nobody sees the one of a service (session 0).
        self.window = self.desktop and facts.get("session") != 0 and call(self.port, "POST", "/api/window/yield", {})[0] == 404
        if status != 200:  # before 0.29: no blockers list, only the busy count
            status, body = call(self.port, "GET", "/api/status")
            require(status == 200, f"Cannot read the status of port {self.port}")
            restart = {"blockers": [{"kind": "busy_tabs", "count": body["busy"]}] if body["busy"] else []}
        self.browsers = self.browser_plan(restart.get("handover", {}).get("profiles"))
        self.handover = any("reason" not in item for item in self.browsers)
        # Tabs that stay open do not count as work in progress.
        self.blockers = (restart["handover"] if self.handover else restart)["blockers"]
        return {"port": self.port, "from": self.before, "to": self.version, "config": str(self.source), "mode": "desktop" if self.desktop else "server",
                **({"user": self.user} if self.user else {}), "environment": self.unread or sorted(self.settings),
                "moves": [str(part) for part in self.move] if self.move else None, "closes": "cleanly" if self.clean else "by request, then by force", "blockers": self.blockers,
                "browsers": self.browsers, **({"starts": self.version} if start_record.recorded(self.home, self.port) else {})}

    def take_settings(self):
        """Puts what the process has as environment variables into the config. Returns why not all of it is known, if so."""
        variables = self.environment(self.pid)
        named = self.config.get("environment", {})
        if variables is not None:
            self.proxies = {name: variables[name] for name in rollout.PROXY_VARIABLES if variables.get(name)}
            self.settings = {**named, **instance_settings(variables)}
        else:
            # The key store is the one setting a running release tells by itself, and the one that costs sign-ins.
            weak = call(self.port, "GET", "/api/secrets")[1].get("backend") == "file"
            self.settings = {**({"KEY_BACKEND": "file"} if weak else {}), **named}
        if self.settings:
            self.config["environment"] = self.settings
        return None if variables is not None else f"the environment of PID {self.pid} cannot be read; known: {', '.join(sorted(self.settings)) or 'nothing'}"

    def lost_settings(self, pid):
        """Settings of the instance that the process does not have or has another value for."""
        variables = self.environment(pid)
        if variables is None:
            return []
        has = instance_settings(variables)
        return [f"the setting WAYMARK_{name}" for name, value in self.settings.items() if has.get(name) != value] + \
            [f"the exit set by {name}" for name in rollout.PROXY_VARIABLES if self.proxies is not None and self.proxies.get(name) != (variables.get(name) or None)]

    def browser_plan(self, running):
        """What happens to each browser that runs now: it stays open, or it restarts and why."""
        if running is None:  # before 0.33
            return [{"result": "restarted", "reason": f"{self.before} cannot leave its browsers open"}]
        why = None
        if self.move:
            why = "its data moves out of the release folder"
        elif not (self.app / "dist/browser/engine/handover/keeperEntry.js").is_file():
            why = f"{self.version} cannot take a running browser over"
        rows = [(item, item.get("reason") or why) for item in running]
        return [{"profile": item["profile"], "engine": item["engine"], "tabs": len(item["pages"]),
                 "result": "restarted" if reason else "handed_over", **({"reason": reason} if reason else {})} for item, reason in rows]

    def what_became(self):
        """The same after the restart, as the release that runs now found it."""
        last = call(self.port, "GET", "/api/restart")[1].get("handover", {}).get("last") if self.handover else None
        return last["browsers"] if last else [{**item, "result": "restarted", "reason": item.get("reason", "the release that started did not find it")} for item in self.browsers]

    def ask_to_close(self, force):
        body = {"force": force, "returns": True, **({"handover": True, "seconds": HANDOVER_SECONDS} if self.handover else {})}
        return call(self.port, "POST", "/api/restart/quit", body, timeout=60)

    def lock_file(self):
        return Path(self.config["browser"]["userDataDir"]) / DATA_LOCK

    def close(self):
        if self.clean:
            status, body = self.ask_to_close(self.force)
            require(status == 200, f"Port {self.port} refused to close: {body.get('blockers') or body.get('error') or status}")
        else:
            # Older releases have no quit call. Closing the window is the clean way; a server has none, so it is ended.
            # Chromium writes cookies up to 30 s late: the wait lets it finish before anything is ended by force.
            if not self.desktop:
                time.sleep(COOKIE_FLUSH_SECONDS)
            subprocess.run(["taskkill", "/PID", str(self.pid)], capture_output=True)
        try:
            wait_for(lambda: process_gone(self.pid), 60 if self.clean else COOKIE_FLUSH_SECONDS if self.desktop else 1, "still running")
        except RuntimeError:
            # It has closed its port, so there is no way back to "nothing was changed". Its data is closed once it gives up
            # the lock of its folder; a process that is still there after that hangs in its own exit and writes nothing.
            if self.clean:
                with contextlib.suppress(RuntimeError):
                    wait_for(lambda: process_gone(self.pid) or not self.lock_file().exists(), 60, "still closing")
                self.hung = not process_gone(self.pid)
            if self.hung or not self.clean:
                # A browser that was left open for the next release is not to end with it, so no /T after a clean quit.
                subprocess.run(["taskkill", "/F", *([] if self.clean else ["/T"]), "/PID", str(self.pid)], capture_output=True)
            wait_for(lambda: process_gone(self.pid), 20, f"PID {self.pid} does not exit")
        wait_for(lambda: call(self.port, "GET", "/health", timeout=2)[0] == 0, 20, f"Port {self.port} is still in use")

    @contextlib.contextmanager
    def rehearsal_folder(self):
        """An empty folder beside the instances, with the permissions of its parent.

        The process that uses it may belong to another account than this one. That account can use its own ~/.waymark,
        not our temporary folder, and Python's temporary folders let only their maker in.
        """
        # One at a time for a port, as an upgrade holds the deploy lock: any other is what a computer that went off left.
        for left in self.home.glob(f"rehearsal-{self.port}-*"):
            shutil.rmtree(extended(left), ignore_errors=True)
        with rollout.beside(self.home, f"rehearsal-{self.port}-") as folder:
            yield folder

    def rehearse(self):
        """Start the new release with empty data on a spare port: one that cannot start never costs the old one a restart."""
        with self.rehearsal_folder() as folder:
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", 0))
                port = probe.getsockname()[1]
            trial = Upgrade(port, self.app, home=folder, launcher=self.launcher, running=self.running, manage_firewall=self.manage_firewall)
            trial.desktop, trial.root, trial.account, trial.old = self.desktop, folder, self.account, getattr(self, "old", None)
            config = absolute({"settingsFile": "data/electron-settings.json" if self.desktop else "data/settings.json",
                               "server": {"host": "127.0.0.1", "port": port}, "browser": {"openHomeOnStartup": False, "headless": not self.desktop}}, folder)
            trial.proxies = self.proxies
            trial.settings = config["environment"] = {name: value for name, value in self.settings.items() if name not in NOT_REHEARSED}
            rollout.write(folder / "config.json", config)
            try:
                trial.pid = trial.start(self.app, folder / "config.json", self.version)["pid"]
            except (OSError, RuntimeError, subprocess.SubprocessError) as error:
                evidence = trial.evidence()
                self.keep_trial(folder)
                trial.end_launched()
                raise RuntimeError(f"{self.version} does not start on this machine; {self.before} keeps running. {error}\n{evidence}") from None
            trial.clean = call(port, "GET", "/api/restart")[1].get("canQuit", False)
            trial.force = True
            trial.close()

    def keep_trial(self, folder: Path) -> None:
        """What the failed trial wrote, since an unattended update has nobody who reads it now (#475)."""
        with contextlib.suppress(OSError):
            logs = [log for log in rollout.startup_logs(folder / "startup.log") if log.is_file()]
            if logs:
                self.root.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(max(logs, key=lambda log: log.stat().st_mtime), self.root / TRIAL_LOG)

    def evidence(self):
        """The end of the startup log, or how it was launched when there is no log to read."""
        logs = [log for log in rollout.startup_logs(self.root / "startup.log") if log.is_file()]
        tail = max(logs, key=lambda log: log.stat().st_mtime).read_text(encoding="utf-8", errors="replace")[-600:].strip() if logs else ""
        return tail or f"Nothing was written to startup.log. Launch: {self.launched}, as {self.account or 'this account'}."

    def start(self, app: Path, config: Path, version: str):
        exe = app / "node_modules/electron/dist/electron.exe" if self.desktop else Path(shutil.which("node"))
        entry = app / ("dist/app/electron-main.js" if self.desktop else "dist/index.js")
        own = rollout.clean_env()
        if self.proxies is not None:  # the instance keeps its own way out, whatever the shell that runs the upgrade uses
            own = {**{key: value for key, value in own.items() if key.upper() not in rollout.PROXY_VARIABLES}, **self.proxies}
        env = dict(own, WAYMARK_CONFIG=str(config), WAYMARK_PORT=str(self.port), WAYMARK_INPROCESS="1", WAYMARK_ROLLOUT_BACKGROUND="1")
        if not (app / "dist/core/instanceEnvironment.js").is_file():
            # A release from before 0.35 does not look for them in its config.
            env.update({f"WAYMARK_{name}": value for name, value in self.settings.items()})
        args = tuple(self.settings.get("ELECTRON_ARGS", "").split()) if self.desktop else ()
        script = rollout.write_launch_script(app, exe, entry, env, self.root / "startup.log", self.root / "launch.cmd", args)
        if self.manage_firewall and self.desktop and app != getattr(self, "old", None):
            # #190: the new electron.exe gets the old one's firewall decision before it starts, so no dialog waits.
            self.firewall = windows_firewall.prepare_if_windows(app, getattr(self, "old", None)) or self.firewall
        self.launched = "failed"
        self.launched = self.launcher(script, app, env, desktop=self.desktop, **({"user": self.account} if self.account else {}))

        def ready():
            status, health = call(self.port, "GET", "/health", timeout=4)
            return status == 200 and health.get("version") == version and Path(health["appDir"]).resolve() == app \
                and call(self.port, "GET", "/readyz", timeout=4)[0] == 200 and health
        return wait_for(ready, 90, f"{version} did not become ready; see the newest startup*.log in {self.root}")

    def copies_data(self, data):
        return bool(self.move) or data == self.root / "data"

    def backup_data(self, data, backup):
        if self.copies_data(data):
            copy_data(data, backup)

    def short_of_room(self, data):
        """Why the backup would not fit, or None. Asked while the instance still runs: found out later, it was closed for nothing."""
        needed, free = copied_bytes(data) if self.copies_data(data) else 0, shutil.disk_usage(self.home).free
        return f"The backup needs {needed / 1024 ** 2:,.0f} MB of disk space, and {free / 1024 ** 2:,.0f} MB are free" if needed > free else None

    def apply(self):
        plan = self.plan()
        require(self.force or not self.blockers, f"Work in progress on port {self.port}: {self.blockers}")
        short = self.short_of_room(Path(self.config["browser"]["userDataDir"]).parent)
        require(not short, f"{short}. {self.before} keeps running")
        keep_packs(self.old, self.app)
        self.rehearse()
        before = snapshot(self.port)
        self.root.mkdir(parents=True, exist_ok=True)
        with rollout.switching(self.root):
            return self.switch(plan, before)

    def switch(self, plan, before):
        """From the moment the instance is asked to close until one runs again: the new release, or the one from before."""
        stopped, since = time.monotonic(), round(time.time() * 1000)
        self.close()
        target = self.root / "config.json"
        previous = target.read_bytes() if target.is_file() else None
        data = Path(self.config["browser"]["userDataDir"]).parent
        backup = self.root / "backups" / f"{self.before}-{time.strftime('%Y%m%d-%H%M%S')}"
        moved, stored = False, None
        try:
            stored = self.state("count", self.config)
            try:
                self.backup_data(data, backup)
            except BaseException:
                # Half a backup is none, and it may have taken the room that going back needs.
                shutil.rmtree(extended(backup), ignore_errors=True)
                raise
            config = self.config
            if self.move:
                keep_identity(self.config)
                # One rename on the same volume: instant, and all or nothing.
                wait_for(lambda: self._rename(*self.move), 20, f"Cannot move {self.move[0]}: a file in it is open")
                moved = True
                config = repoint(config, *self.move)
            rollout.write(target, config)
            if self.window:
                rollout.write(Path(config["browser"]["userDataDir"]) / WINDOW_WORD, {"closing": "hides", "minimized": False})
            health = self.start(self.app, target, self.version)
            lost = missing(before, snapshot(self.port)) + self.lost_settings(health["pid"])
            found = call(self.port, "GET", "/api/state")[1].get("atStart") if stored else None
            require(not stored or found, "The new release does not say what it found")
            lost += less(stored, found) if stored else []
            require(not lost, "The new release does not show: " + ", ".join(lost))
        except BaseException as error:
            try:
                self.restore(moved, target, previous, stored)
            except Exception as second:
                raise RuntimeError(f"Upgrade failed: {error}\nGoing back to {self.before} failed too: {second}\nThe data is in {self.config['browser']['userDataDir']}, the copy from before in {backup}.") from error
            raise RuntimeError(f"Upgrade failed and {self.before} is running again: {error}\nBrowsers: {json.dumps(self.what_became(), ensure_ascii=False)}") from error
        if self.window:
            self.take_place(since)
        went = start_record.follow(self.home, self.port, self.app, self.version, python_exe=self.python_exe)
        return {**plan, **went, "browsers": self.what_became(), "pid": health["pid"], "downSeconds": round(time.monotonic() - stopped, 1), "schedules": len(before["schedules"]),
                "profiles": len(before["profiles"]), "compared": {k: v for item in (stored or {"items": []})["items"] if item["keep"] == "must" for k, v in item["counts"].items()},
                "backup": str(backup) if backup.exists() else None, "launch": str(self.root / "launch.cmd"), **({"firewall": self.firewall} if self.firewall else {}),
                **({"hung": f"PID {self.pid} had closed its data and did not end by itself, so it was ended"} if self.hung else {})}

    def take_place(self, since):
        """The Waymarks of a computer have one window (#338), so of several that had one each the last to be upgraded keeps it. One that a person called since then stays."""
        for folder in (self.home / "instances").iterdir():
            if folder.name.isdigit() and int(folder.name) != self.port:
                call(int(folder.name), "POST", "/api/window/yield", {"at": since, "port": self.port}, timeout=5)

    def state(self, action, config, *more):
        """Run the new release's own list of what is stored on the stopped instance. None: that release has no such list."""
        tool = self.app / "dist/core/state/cli.js"
        if not tool.is_file():
            return None
        node = shutil.which("node") or str(self.app / "node_modules/electron/dist/electron.exe")
        with self.rehearsal_folder() as folder:
            rollout.write(folder / "config.json", config)
            done = subprocess.run([node, "--no-warnings", str(tool), action, str(folder / "config.json"), *more], capture_output=True, timeout=120,
                                  cwd=self.app, env={**rollout.clean_env(), "ELECTRON_RUN_AS_NODE": "1"})
        require(done.returncode == 0, f"Cannot {action} what is stored: {done.stderr.decode('utf-8', 'replace')[-600:]}")
        return json.loads(done.stdout)

    def end_launched(self):
        """End what the last start launched and what answers nobody: the start script, with all that it started.

        Left alone, a release that hangs in its start keeps the data folder, which the release before then cannot open; one
        from a rehearsal ran on for good. A script that has ended already leaves nothing to do here.
        """
        script = str(self.root / "launch.cmd").casefold()
        with contextlib.suppress(RuntimeError):  # Windows does not list its processes: then the next start says what is wrong
            for row in self.running():
                if script in (row.get("command") or "").casefold() and PureWindowsPath(row.get("image") or "").name.casefold() in ("cmd.exe", "conhost.exe"):
                    subprocess.run(["taskkill", "/F", "/T", "/PID", str(row["pid"])], capture_output=True)
                    wait_for(lambda: process_gone(row["pid"]), 20, f"PID {row['pid']} does not exit")

    def stop_replacement(self):
        status, health = call(self.port, "GET", "/health", timeout=4)
        if not status:
            self.end_launched()
        elif health.get("pid"):
            # It may have taken the browsers over already: then it leaves them to the old release the same way.
            closing = self.handover and self.ask_to_close(True)[0] == 200
            with contextlib.suppress(RuntimeError):
                wait_for(lambda: process_gone(health["pid"]), 60 if closing else 0, "still running")
            if not process_gone(health["pid"]):
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(health["pid"])], capture_output=True)
            wait_for(lambda: process_gone(health["pid"]), 20, f"PID {health['pid']} does not exit; data is in {self.root / 'data'}")

    def restore(self, moved, target, previous, stored=None):
        """Put the data and the old release back. The new one may have started, so it is stopped first."""
        self.stop_replacement()
        if moved:
            wait_for(lambda: self._rename(self.move[1], self.move[0]), 20, f"Cannot move {self.move[1]} back to {self.move[0]}")
        # The new release may have brought files to a form the old one does not read. Its own copies undo that.
        if stored:
            try:
                self.state("undo", self.config, *filter(None, [stored.get("lastCopy")]))
            except (RuntimeError, OSError, subprocess.SubprocessError) as error:
                print(f"Files in a new form were not put back: {error}", file=sys.stderr)
        if previous is None:
            target.unlink(missing_ok=True)
        else:
            rollout.write(target, previous)
        self.start(self.old, self.source, self.before)

    @staticmethod
    def _rename(source, destination):
        try:
            source.rename(destination)
            return True
        except PermissionError:  # a browser process is still closing its files
            return False


def main():
    import msvcrt
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, required=True, help="the running instance")
    parser.add_argument("--to", type=Path, required=True, help="staged release folder")
    parser.add_argument("--config", type=Path, help="the instance's config file, when it is kept outside the release")
    parser.add_argument("--apply", action="store_true", help="do it; without this only the plan is shown")
    parser.add_argument("--force", action="store_true", help="upgrade even while work is in progress")
    parser.add_argument("--allow-downgrade", action="store_true", help="switch to a release older than the running one")
    staged_release.add_options(parser)
    opts = parser.parse_args()
    staged_release.require(opts.to.resolve(), opts)
    upgrade = Upgrade(opts.port, opts.to, opts.config, force=opts.force, allow_downgrade=opts.allow_downgrade)
    upgrade.home.mkdir(exist_ok=True)
    with (upgrade.home / "update.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        try:
            result = upgrade.apply() if opts.apply else upgrade.plan()
            # The port stays, so nobody is moved. Clients that reached nobody before still do, and this is the moment to say it (#49).
            left = registered_clients.stranded(upgrade.home)
            gone = old_copies.after_update(upgrade.home) if opts.apply else None
            print(json.dumps({**result, **({"clients": left} if left else {}), **({"tidied": gone} if gone else {})}, indent=2, ensure_ascii=False))
        except RuntimeError as error:
            raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
