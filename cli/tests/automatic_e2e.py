"""Explicit Windows smoke test: npm run build, then python cli/tests/automatic_e2e.py.

Two copies of one local build simulate consecutive versions. This tests discovery,
strict restart and in-place activation, not publication or an old-release migration.
No desktop, browser, service registration, global CLI or existing instance is used.
"""
from __future__ import annotations

from functools import partial
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import automatic_targets as auto  # noqa: E402
import rollout_windows as rollout  # noqa: E402
import update_fleet  # noqa: E402
import upgrade_windows as up  # noqa: E402


def fixture(home: Path, name: str, version: str) -> Path:
    import _winapi
    app = home / "releases" / name
    shutil.copytree(ROOT / "dist", app / "dist")
    (app / "config").mkdir()
    defaults = rollout.read(ROOT / "config/default.json")
    defaults.update(network={"checkEgress": False})
    rollout.write(app / "config/default.json", defaults)
    rollout.write(app / "package.json", {**rollout.read(ROOT / "package.json"), "version": version})
    _winapi.CreateJunction(str(ROOT / "node_modules"), str(app / "node_modules"))
    return app


def no_system_launch(*args, **kwargs):
    raise AssertionError("Smoke test forbids WMI and Task Scheduler launch")


class ServerOnly(auto.AutomaticUpgrade):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.launcher = partial(rollout.launch_detached, wmi_launcher=no_system_launch, task_launcher=no_system_launch)


def run(home: Path, external: bool = False) -> None:
    version = rollout.read(ROOT / "package.json")["version"]
    major, minor, patch_number = version.split(".")
    target = f"{major}.{minor}.{int(patch_number) + 1}"
    old, new = fixture(home, "first", version), fixture(home, "next", target)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    print(f"Local fixture {version} -> {target} on port {port}", flush=True)
    root = home / "instances" / str(port)
    root.mkdir(parents=True)
    data = home.parent / "external" if external else root / "data"
    data.mkdir(parents=True)
    config = root / "config.json"
    settings = up.absolute({
        "server": {"host": "127.0.0.1", "port": port},
        "browser": {"headless": True, "openHomeOnStartup": False},
        "environment": {"HOME": str(home), "KEY_BACKEND": "file"},
    }, root)
    if external:
        settings = up.repoint(settings, root / "data", data)
        (data / "unrelated.txt").write_text("not Waymark data")
    rollout.write(config, settings)
    rollout.write(data / "settings.json", {"profiles": {"fixture": {"label": "Local", "geo": "host"}}})
    env = {**os.environ, "WAYMARK_CONFIG": str(config), "WAYMARK_PORT": str(port)}
    node = shutil.which("node")
    up.require(node, "Node.js must be on PATH")
    launch = rollout.write_launch_script(old, node, old / "dist/index.js", env, root / "startup.log", root / "launch.cmd")
    with (root / "first.log").open("wb") as log:
        first = subprocess.Popen([node, str(old / "dist/index.js")], cwd=old, env=env, stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)

    def ready():
        if first.poll() is not None:
            raise RuntimeError("Server exited: " + (root / "first.log").read_text(encoding="utf-8", errors="replace")[-1000:])
        return up.call(port, "GET", "/readyz", timeout=2)[0] == 200 and rollout.get(port, "/health")

    try:
        info = up.wait_for(ready, 60, "Fixture did not start")
        up.require(info["pid"] == first.pid and Path(info["appDir"]) == old, "Another process occupies the test port")
        before = up.snapshot(port)
        up.require("fixture" in before["profiles"], "Missing test profile")
        if external:
            (home / "updates").mkdir()
            rollout.write(home / "updates/policy.json", {"schema": 1, "enabled": True, "external": auto.enroll_data(home, [port])})
        with update_fleet.lock(home):
            rows = auto.targets(home, target)
            print("Initial:", rows, flush=True)
            up.require(rows == [{"port": port, "version": version, "state": "ready", "app": str(old)}], "Not eligible")
            status, _ = up.call(port, "POST", "/api/restart/quit", {"strict": True, "expectedPid": first.pid, "expectedStartedAt": "stale"})
            up.require(status == 409 and rollout.get(port, "/health")["pid"] == first.pid, "Stale identity was not refused")
            deferred = auto.activate(home, port, new, can_switch=lambda: False)
            print("Policy withdrawn:", deferred, flush=True)
            up.require(deferred.get("state") == "waiting" and rollout.get(port, "/health")["pid"] == first.pid,
                       "Withdrawing approval during rehearsal did not leave the original server running")
            if external:
                with patch.object(up, "missing", return_value=["injected post-start check failure"]):
                    failed = auto.activate(home, port, new)
                recovered = rollout.get(port, "/health")
                up.require(failed["state"] == "failed" and recovered["pid"] != first.pid and Path(recovered["appDir"]) == old,
                           "Original version did not return after the failed acceptance check")
                up.require(before == up.snapshot(port), "Recovery lost state")
                print("Verified rollback after injected failure, PID", recovered["pid"], flush=True)
            result = auto.activate(home, port, new)
            print("Activation:", result, flush=True)
            up.require(result.get("state") == "updated", "Activation failed")
            after = rollout.get(port, "/health")
            up.require(after["pid"] != first.pid and Path(after["appDir"]) == new and after["version"] == target, "Wrong replacement")
            up.require(first.wait(timeout=10) == 0, "Original server did not exit cleanly")
            up.require(str(new) in launch.read_text(encoding="utf-8"), "Stale launch script")
            up.require(not (home / "install.json").exists(), "Unexpected installation record")
            up.require(any((root / "backups").glob("*/settings.json")), "No settings backup")
            up.require(not any((root / "backups").glob("*/unrelated.txt")), "Backed up unrelated files")
            up.require(before == up.snapshot(port), "Instance state changed")
            current = [{"port": port, "state": "current", "version": target}]
            up.require(auto.targets(home, target) == current and auto.activate(home, port, new) == current[0], "Not idempotent")
            up.require(rollout.get(port, "/health")["pid"] == after["pid"], "Redundant restart")
            print(f"Verified stale restart refusal, backup, profile, launch and no-op retry; PID {first.pid} -> {after['pid']}", flush=True)
    finally:
        status, info = up.call(port, "GET", "/health", timeout=3)
        if status == 200 and Path(info.get("appDir", "")) in (old, new):
            status, _ = up.call(port, "POST", "/api/restart/quit", {"strict": True, "expectedPid": info["pid"], "expectedStartedAt": info["startedAt"]})
            up.require(status == 200, "Fixture refused shutdown")
            up.wait_for(lambda: up.process_gone(info["pid"]), 30, "Fixture did not exit")
        if first.poll() is None:
            first.terminate()
        first.wait(timeout=10)


def main():
    up.require(os.name == "nt", "Windows only")
    up.require((ROOT / "dist/index.js").is_file(), "Run npm run build first")
    with tempfile.TemporaryDirectory(prefix="wm-automatic-") as temp:
        user = Path(temp).resolve()
        home = user / ".waymark"
        env = {k: v for k, v in os.environ.items() if k.upper() in {
            "PATH", "PATHEXT", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "PSMODULEPATH", "PROCESSOR_ARCHITECTURE",
        }}
        env.update(HOME=str(user), USERPROFILE=str(user), TEMP=str(user), TMP=str(user), APPDATA=str(user / "Roaming"),
                   LOCALAPPDATA=str(user / "Local"), WAYMARK_HOME=str(home), WAYMARK_KEY_BACKEND="file")
        with patch.dict(os.environ, env, clear=True), patch.object(auto, "AutomaticUpgrade", ServerOnly), \
                patch.object(up.windows_firewall, "prepare_if_windows", no_system_launch):
            run(home, external="--external" in sys.argv)
    print("PASSED (local fixture)")


if __name__ == "__main__":
    main()
