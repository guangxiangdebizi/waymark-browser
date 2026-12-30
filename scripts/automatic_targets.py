"""Read-only discovery and unattended in-place activation of enrolled Windows instances.

The caller owns update.lock and supplies the verified release. Only a ready row
has a local dependency source; callers must not publish or persist that path.
"""
from __future__ import annotations

import hashlib
import http.client
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time

import rollout_windows as rollout
import upgrade_windows as upgrade
import windows_process

ERRORS = (OSError, ValueError, TypeError, AttributeError, KeyError, RuntimeError, subprocess.SubprocessError,
          http.client.HTTPException, rollout.verify_release.VerificationError)


# After which it is looked at how far an instance that was asked to close has come.
CLOSING_SECONDS = 60


class Deferred(Exception):
    """An expected refusal before a live instance has been stopped."""

    def __init__(self, reason: str, state: str = "blocked"):
        self.reason, self.state = reason, state


def _require(ok, reason):
    if not ok:
        raise Deferred(reason)


def _version(value: str) -> str:
    _require(isinstance(value, str) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value), "Not a stable release")
    return value


def _reject_link(metadata):
    _require(not stat.S_ISLNK(metadata.st_mode) and not getattr(metadata, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT,
             "Linked data needs a manual backup")


def _check_path(path: Path, root: Path):
    _require(path.is_absolute() and path.is_relative_to(root) and ".." not in path.parts and not path.drive.startswith("\\\\"),
             "Path is outside the enrolled data folder")
    for entry in (path, *path.parents):
        try:
            metadata = entry.lstat()
        except FileNotFoundError:
            continue
        _reject_link(metadata)
        if entry == root:
            break


def _overlap(left: Path, right: Path) -> bool:
    return left.is_relative_to(right) or right.is_relative_to(left)


def _external_pin(home: Path, file: Path, profile: Path, config: dict) -> str:
    data = profile.parent
    _require(data.is_absolute() and data.parent != data and not _overlap(data, home) and data != Path.home(),
             "Expected a dedicated external data folder")
    _check_path(profile, Path(data.anchor))
    _require(profile.name in ("profile", "electron-profile") and not config["browser"].get("profilesRoot"),
             "Expected one dedicated profile folder")
    settings = Path(config["settingsFile"])
    audit = Path(config["audit"]["directory"])
    _require(settings.parent == data and settings.name in ("settings.json", "browser-settings.json", "electron-settings.json")
             and Path(config["taskDirectory"]) == data / "tasks" and audit in (data / "audit", data / "electron-audit"),
             "External state is not in the standard folders")
    marker = profile / "waymark-instance.json"
    for item in (settings, marker, data / "tasks", audit):
        _check_path(item, data)
    _require(settings.is_file() and marker.is_file(), "External profile or settings are missing")
    for other in (home / "instances").glob("*/config.json"):
        if other == file:
            continue
        sibling = rollout.read(other)
        shared = (Path(sibling["browser"]["userDataDir"]).parent, Path(sibling["settingsFile"]).parent,
                  Path(sibling["taskDirectory"]), Path(sibling["audit"]["directory"]))
        _require(all(folder.is_absolute() and not _overlap(data, folder.resolve()) for folder in shared),
                 "External data folder is shared")
    identity = "\0".join((file.parent.name, os.path.normcase(str(data.resolve(strict=True))), profile.name, settings.name, audit.name))
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()


def _registered_config(home: Path, port: int) -> tuple[Path, Path, dict]:
    _require(type(port) is int and 0 < port <= 65535, "Invalid port")
    root = home / "instances" / str(port)
    file, data = root / "config.json", root / "data"
    _require(file.is_file() and (root / "launch.cmd").is_file(), "Instance is not enrolled")
    _require(all(path.resolve() == path for path in (file, data, root / "launch.cmd", root / "backups")),
             "Instance files are outside the managed folder")
    config = rollout.read(file)
    _require(config["server"]["port"] == port, "Registration port mismatch")
    profile = Path(config["browser"]["userDataDir"])
    return file, profile, config


def enroll_data(home: Path, ports: list[int]) -> dict[str, str]:
    """Resolve explicitly selected registrations locally. Never infer consent from a configured path."""
    home = home.resolve()
    selected = {}
    for port in ports:
        try:
            selected[str(port)] = _external_pin(home, *_registered_config(home, port))
        except Deferred as error:
            raise ValueError(error.reason) from None
        except ERRORS:
            raise ValueError("Cannot verify external data registration") from None
    return selected


def _registration(home: Path, port: int) -> Path:
    file, profile, config = _registered_config(home, port)
    data = file.parent / "data"
    if profile.parent != data:
        policy = home / "updates" / "policy.json"
        _check_path(policy, home)
        _require(policy.is_file(), "Custom data location needs explicit enrollment")
        saved = rollout.read(policy)
        known = saved.get("external", {}).get(str(port))
        _require(saved.get("schema") == 1 and saved.get("enabled") is True and known,
                 "Custom data location needs explicit enrollment")
        _require(known == _external_pin(home, file, profile, config), "External data registration changed")
        return profile
    _require(profile.resolve() == profile, "Custom data location needs a manual backup")
    for path in (config.get("settingsFile"), config.get("taskDirectory"), config.get("audit", {}).get("directory")):
        _require(path and Path(path).resolve().is_relative_to(data), "Custom data location needs a manual backup")
    return profile


def _copy_external(data: Path, backup: Path, files: list[str], profile: Path, settings: Path):
    """Copy only registry-selected state and the dedicated browser profile, never a project root."""
    selected = {Path(name) for name in files}
    _require(profile in selected and settings in selected and data not in selected, "Incomplete external backup plan")
    caches = shutil.ignore_patterns(*upgrade.CACHES, *upgrade.HANDOVER_RECORDS)

    def checked(folder, names):
        for name in names:
            _reject_link((Path(folder) / name).lstat())
        return caches(folder, names)

    for source in selected:
        _check_path(source, data)
    backup.mkdir(parents=True)
    for source in selected:
        target = backup / source.relative_to(data)
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_dir():
            shutil.copytree(upgrade.extended(source), upgrade.extended(target), ignore=checked)
        else:
            shutil.copy2(source, target)


def _owner(home: Path, port: int, *, recovering: Path | None = None) -> tuple[dict, Path, Path]:
    # Rolling back is part of the authorized switch, even if the policy was turned off since.
    profile = recovering or _registration(home, port)
    if recovering:
        _check_path(profile, Path(profile.anchor))
    # Do not send a local access token to a listener based on a stale port record.
    try:
        info = rollout.get(port, "/health")
    except (ConnectionError, TimeoutError):
        raise Deferred("Instance is not running or not ready", "waiting") from None
    pid = info.get("pid")
    _require(info.get("mcp") == "/mcp" and type(pid) is int and pid > 0 and info.get("startedAt"), "Unrecognized listener")
    version = _version(info["version"])
    app = Path(info["appDir"])
    _require(app.is_absolute() and app.resolve() == app and (app == home / "app" or app.parent == home / "releases")
             and not (app / ".git").exists(), "Unmanaged application folder")
    package = rollout.read(app / "package.json")
    _require(package.get("name") == "waymark-browser" and package.get("version") == version, "Application identity mismatch")
    lock = rollout.read(profile / upgrade.DATA_LOCK)
    _require(lock.get("role") == "control" and lock.get("pid") == pid and lock.get("port") == port, "Profile owner mismatch")
    facts = windows_process.describe(pid)
    _require(facts.get("owner") and facts["owner"].casefold() == (facts.get("me") or "").casefold()
             and windows_process.desktop_process(facts) is not None, "Cannot confirm process owner")
    command = (facts.get("command") or "").replace("\\", "/").casefold()
    _require(any((app / entry).as_posix().casefold() in command for entry in ("dist/index.js", "dist/app/electron-main.js")),
             "Process registration mismatch")
    return info, app, profile


def _stay_open(port: int, answer: dict) -> bool:
    """Browsers that a restart would leave open while their files are to be copied. The app closes them with its window, as it did before it could do otherwise."""
    return any(not row.get("reason") for row in answer.get("handover", {}).get("profiles", [])) \
        and upgrade.call(port, "GET", "/api/settings")[1].get("mode") != "desktop"


def _idle(port: int, profile: Path, external: bool):
    status, answer = upgrade.call(port, "GET", "/api/restart?strict=1")
    _require(status == 200 and answer.get("ok") is True and answer.get("strict") is True,
             "Manual upgrade required for strict restart support")
    _require(answer.get("canQuit") is True and Path(answer.get("userDataDir", "")).resolve() == profile,
             "Cannot confirm a clean restart of this profile")
    _require(isinstance(answer.get("blockers"), list), "Restart status is incomplete")
    if answer["blockers"] or answer.get("ready") is not True:
        raise Deferred("Work in progress or page state unknown", "waiting")
    if external and _stay_open(port, answer):
        raise Deferred("Waiting for external profile browsers to close before backup", "waiting")


def _inspect(home: Path, port: int, version: str) -> tuple[dict, dict]:
    row = {"port": port}
    try:
        info, app, profile = _owner(home, port)
        row["version"] = info["version"]
        key = rollout.verify_release.version_key
        if key(info["version"]) >= key(_version(version)):
            return {**row, "state": "current" if info["version"] == version else "newer"}, info
        _idle(port, profile, profile.parent != home / "instances" / str(port) / "data")
        return {**row, "state": "ready", "app": str(app)}, info
    except Deferred as error:
        return {**row, "state": error.state, "reason": error.reason}, {}
    except ERRORS:
        return {**row, "state": "blocked", "reason": "Cannot verify the registered instance"}, {}


def targets(home: Path, version: str) -> list[dict]:
    home = home.resolve()
    ports = {int(p.parent.name) for p in (home / "instances").glob("*/config.json")
             if p.parent.name.isdecimal() and 0 < int(p.parent.name) <= 65535}
    rows = []
    install = home / "install.json"
    if install.exists() or not ports:
        try:
            port = rollout.read(install).get("port")
        except ERRORS:
            port = None
        if type(port) is int and 0 < port <= 65535:
            ports.add(port)
        else:
            # Zero is a status-only row, never a port to probe.
            rows.append({"port": 0, "state": "blocked", "reason": "Default installation is not enrolled"})
    return rows + [_inspect(home, port, version)[0] for port in sorted(ports)]


class AutomaticUpgrade(upgrade.Upgrade):
    """Use the normal rehearsal, backup and recovery. Never fall back to killing a live instance."""

    def __init__(self, home, port, app, expected, can_switch=lambda: True):
        python = Path(sys.executable)
        if python.name.lower() == "pythonw.exe":
            python = python.with_name("python.exe")
        super().__init__(port, app, home=home, python_exe=str(python), manage_firewall=False,
                         describe=windows_process.describe, environment=windows_process.environment)
        self.expected = expected
        self.can_switch = can_switch

    def take_settings(self):
        _require(self.pid == self.expected["pid"], "Listener changed")
        return super().take_settings()

    def plan(self):
        plan = super().plan()
        _require(self.clean and not self.unread and not self.user and not self.move and self.pid == self.expected["pid"]
                 and self.before == self.expected["version"] and self.old == Path(self.expected["appDir"]), "Instance changed")
        if self.desktop and self.handover and self.lock_file().parent.parent != self.root / "data":
            self.handover = False
            plan["browsers"] = self.browsers = [{**row, "result": "restarted", "reason": row.get("reason", "its files are copied while it is closed")} for row in self.browsers]
        if self.blockers or (self.handover and self.lock_file().parent.parent != self.root / "data"):
            raise Deferred("Work in progress", "waiting")
        if short := self.short_of_room(self.lock_file().parent.parent):
            raise Deferred(short)
        return plan

    def backup_data(self, data, backup):
        if data == self.root / "data":
            return super().backup_data(data, backup)
        profile = self.lock_file().parent
        _check_path(profile, Path(profile.anchor))
        _require(not self.lock_file().exists(), "External profile is not closed")
        plan = self.state("backup-files", self.config)
        upgrade.require(plan and isinstance(plan.get("files"), list), "This release cannot select external state")
        _copy_external(data, backup, plan["files"], profile, Path(self.config["settingsFile"]))

    def _quit(self, info, profile, *, rollback=False):
        _idle(self.port, profile, profile.parent != self.root / "data")
        body = {"strict": True, "force": False, "returns": True, "expectedPid": info["pid"], "expectedStartedAt": info["startedAt"]}
        if self.handover:
            body.update(handover=True, seconds=upgrade.HANDOVER_SECONDS)
        if not rollback and not self.can_switch():
            raise Deferred("Update policy changed during rehearsal", "waiting")
        status, answer = upgrade.call(self.port, "POST", "/api/restart/quit", body, timeout=60)
        if status == 409:
            raise Deferred("Work or listener changed during rehearsal", "waiting")
        # 0: the answer was lost, and the quit may have been taken.
        upgrade.require(status == 0 or status == 200 and answer.get("pid") == info["pid"] and answer.get("ok") is True, "Unconfirmed quit")
        self._wait_until_closed(info["pid"], confirmed=status == 200)
        upgrade.wait_for(lambda: upgrade.call(self.port, "GET", "/health", timeout=2)[0] == 0, 20, "Port is still occupied")

    def _wait_until_closed(self, pid, *, confirmed):
        """Nobody but this worker starts the instance again, so it does not give up on one that closes slowly: that one would stay down."""
        asked = time.monotonic()
        while not upgrade.process_gone(pid):
            if time.monotonic() - asked > CLOSING_SECONDS:
                answers = upgrade.call(self.port, "GET", "/health", timeout=2)[0]
                if not answers and not self.lock_file().exists():
                    return  # its data and its port are closed; it hangs in its own exit
                if answers and not confirmed:
                    raise Deferred("The request to close did not arrive", "waiting")
            time.sleep(0.5)

    def close(self):
        info, app, profile = _owner(self.home, self.port)
        _require(app == self.old and profile == self.lock_file().parent and info["pid"] == self.pid
                 and info["startedAt"] == self.expected["startedAt"], "Listener changed during rehearsal")
        self._quit(info, profile)

    def stop_replacement(self):
        if upgrade.call(self.port, "GET", "/readyz", timeout=4)[0] != 200:
            # It has ended or hangs in its start, so it served nobody and cannot be asked. The lock of the data says nothing:
            # one whose process is gone stays behind, and the next start takes it over.
            status, health = upgrade.call(self.port, "GET", "/health", timeout=4)
            upgrade.require(not status or Path(health.get("appDir") or "").resolve() == self.app, "Another program answers on the port")
            return super().stop_replacement()
        try:
            info, app, profile = _owner(self.home, self.port, recovering=self.lock_file().parent)
            upgrade.require(app == self.app and info["version"] == self.version, "Replacement changed")
            self._quit(info, profile, rollback=True)
        except Deferred as error:
            raise RuntimeError("Cannot safely stop the replacement") from error


def activate(home: Path, port: int, app: Path, can_switch=lambda: True) -> dict:
    home = home.resolve()
    try:
        version = _version(rollout.read(app / "package.json")["version"])
    except (Deferred, *ERRORS):
        return {"port": port, "state": "blocked", "reason": "The staged release cannot be read"}
    expected = {}
    try:
        row, expected = _inspect(home, port, version)
        if row["state"] != "ready":
            if row["state"] == "newer":
                return {**row, "state": "blocked", "reason": "A newer version is running"}
            return row
        result = AutomaticUpgrade(home, port, app, expected, can_switch).apply()
        starts = result.get("starts", {})
        if not isinstance(starts, dict) or starts.get("left") or result.get("commandLine", {}).get("left") or isinstance(result.get("skills"), str):
            return {"port": port, "version": version, "state": "blocked", "reason": "Instance updated; startup, CLI or skills need attention"}
        return {"port": port, "state": "updated", "version": version}
    except Deferred as error:
        return {"port": port, "state": error.state, "reason": error.reason}
    except ERRORS:
        return {"port": port, "state": "failed", **_left_running(port, expected, version)}


def _left_running(port: int, expected: dict, version: str) -> dict:
    """What a failed activation left on the port. Asked there, because a failed step does not say what became of the ones before."""
    health = upgrade.call(port, "GET", "/health", timeout=4)[1]
    now, before = health.get("version"), expected.get("version")
    if now and now == before:
        kept = health.get("pid") == expected["pid"]
        return {"version": now, "reason": f"{version} failed its trial; {before} was not stopped" if kept else f"{version} failed; {before} runs again"}
    if now == version:
        return {"version": now, "reason": f"{version} runs, but a check after its start failed and it could not be stopped safely. Compare its data with the backup"}
    return {"reason": f"{version} failed and nothing runs on this port now. Look at the newest startup.log beside launch.cmd, then start launch.cmd"}
