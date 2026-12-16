"""Side-by-side updates of an existing, managed Windows Waymark installation.

Each invocation takes the user-level deploy lock. Stage and start are separate
so a desktop can start in the interactive session. Only admit changes routing.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import site
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import zipfile


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write(path, data):
    if not isinstance(data, bytes):
        data = (json.dumps(data, indent=2) + "\n").encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def get(port, path):
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=4)) as conn:
        conn.request("GET", path)
        response = conn.getresponse()
        require(response.status == 200, f"{port}{path}: HTTP {response.status}")
        data = json.loads(response.read())
        require(data.get("ok") is True, f"{port}{path}: not ready")
        return data


def clean_env():
    return {k: v for k, v in os.environ.items()
            if not k.upper().startswith(("WAYMARK_", "AGENT_BROWSER_", "ELECTRON_", "PYTHONPATH", "NODE_OPTIONS"))}


def ports(home):
    uri = (home / "rollout.sqlite").as_uri() + "?mode=ro"
    with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("BEGIN")
        current, = db.execute("SELECT port FROM current WHERE id=1").fetchone()
        return current, dict(db.execute("SELECT port, COUNT(*) FROM pins GROUP BY port"))


def dependencies(app):
    lock = read(app / "package-lock.json")
    lock.pop("version", None)
    lock["packages"][""].pop("version", None)
    return lock


def run(command, root, **kwargs):
    return subprocess.check_output(command, cwd=root, env=clean_env(), text=True, timeout=180, **kwargs).strip()


class Release:
    def __init__(self, opts):
        self.home = Path.home() / ".waymark"
        self.install = self.home / "install.json"
        self.pointer = Path(site.getusersitepackages()) / "waymark_browser" / "__init__.py"
        self.port = opts.port
        self.version = opts.version
        self.sha = opts.sha256
        self.commit = opts.commit
        self.mode = opts.mode
        self.app = self.home / "releases" / f"{self.version}-{self.commit[:12]}"
        self.record = self.app / "deployment.json"
        self.process = self.app / "launched.json"
        self.source = self.app / "cli" / "src" / "waymark_browser"
        self.manifest = dict(port=self.port, release=self.sha, commit=self.commit, app_dir=str(self.app))

    def preflight(self):
        old = read(self.install)
        current, pins = ports(self.home)
        require(current == old["port"], "install/ledger disagree")
        require(self.pointer.is_file(), "Missing user CLI package")
        actual = run([sys.executable, "-c", "import waymark_browser as w;print(w.__file__)"], self.home)
        require(Path(actual).resolve() == self.pointer.resolve(), "Unexpected active CLI installation")
        require(1024 <= self.port <= 65535, "Invalid port")
        require(self.port not in pins and self.port != current, "Refusing a reserved port")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", self.port))
        return old

    def stage(self, archive, deps):
        require(hashlib.sha256(archive.read_bytes()).hexdigest() == self.sha, "Archive digest mismatch")
        if self.record.exists():
            self.verify_stage()
            return
        old = self.preflight()
        require(not self.app.exists(), "Incomplete stage exists; inspect before retrying")
        with zipfile.ZipFile(archive) as bundle:
            require(len(bundle.namelist()) == len(set(bundle.namelist())), "Duplicate entries")
            for name in bundle.namelist():
                require((self.app / name).resolve().is_relative_to(self.app) and ":" not in name,
                        "Unsafe archive name")
            self.app.mkdir()
            bundle.extractall(self.app)
        require(not (self.app / "data").exists() and not (self.app / "config/local.json").exists(),
                "Release must not contain local settings")
        require(read(self.app / "package.json")["version"] == self.version, "Version mismatch")
        require(dependencies(self.app) == dependencies(deps), "Dependency lock differs")
        modules = (deps / "node_modules").resolve(strict=True)
        # Copy only dependencies; never share live Chrome or Electron data across generations.
        shutil.copytree(modules, self.app / "node_modules", ignore=shutil.ignore_patterns(".cache"))
        node = shutil.which("node")
        run([node, "node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], self.app)
        run([node, "scripts/copy-app-assets.mjs"], self.app)
        installed = run([sys.executable, "-m", "waymark_browser", "--version"], self.source.parent)
        require(installed == "waymark-browser " + self.version, "Wrong staged CLI")
        write(self.record, dict(new=self.manifest, old=old, mode=self.mode, version=self.version))

    def verify_stage(self):
        record = read(self.record)
        require(record["new"] == self.manifest and record["mode"] == self.mode
                and record["version"] == self.version, "Different staged build")
        return record

    def start(self):
        record = self.verify_stage()
        if self.process.exists():
            return self.check()
        require(self.preflight() == record["old"], "Existing installation changed")
        desktop = self.mode == "desktop"
        cfg = read(self.app / "config/electron.json") if desktop else {"browser": {}}
        cfg["browser"].update(openHomeOnStartup=False, headless=not desktop)
        cfg["server"] = {"host": "127.0.0.1", "port": self.port}
        write(self.app / "rollout.json", cfg)
        exe = self.app / "node_modules/electron/dist/electron.exe" if desktop else shutil.which("node")
        entry = self.app / ("dist/app/electron-main.js" if desktop else "dist/index.js")
        env = dict(clean_env(), WAYMARK_CONFIG="./rollout.json", WAYMARK_PORT=str(self.port),
                   WAYMARK_INPROCESS="1", WAYMARK_ROLLOUT_BACKGROUND="1")
        with (self.app / "startup.log").open("ab") as log:
            child = subprocess.Popen([exe, entry], cwd=self.app, env=env, stdin=subprocess.DEVNULL,
                                     stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)
        write(self.process, {"pid": child.pid})
        for _ in range(60):
            require(child.poll() is None, "New process exited; inspect startup.log")
            try:
                self.identity()
                break
            except (OSError, RuntimeError, http.client.HTTPException):
                time.sleep(1)
        return self.check()

    def identity(self):
        info = get(self.port, "/health")
        require(info.get("pid") == read(self.process)["pid"] and info.get("version") == self.version
                and Path(info["appDir"]).resolve() == self.app and info.get("startedAt"), "Wrong listener")
        get(self.port, "/readyz")
        return info["pid"], info["startedAt"]

    def check(self):
        self.verify_stage()
        identity = self.identity()
        from waymark_browser.client import Client
        client = Client(f"http://127.0.0.1:{self.port}", timeout=10,
                        headers={"X-Waymark-Client": "cli/rollout", "X-Waymark-Session": "rollout-" + self.commit[:12]})
        tools = client.tools()
        require({"tabs", "read"} <= {item["name"] for item in tools}, "MCP tools not ready")
        require(self.identity() == identity, "Listener changed during preflight")
        return {"pid": identity[0], "tools": len(tools), "version": self.version, "port": self.port}

    def admit(self):
        from waymark_browser import routing
        record = self.verify_stage()
        info = self.check()
        old = record["old"]
        current, pins = ports(self.home)
        if current == self.port and read(self.install) == self.manifest:
            return info
        require(current == old["port"] and self.port not in pins and read(self.install) == old,
                "Routing or installation changed during staging")
        backup = self.home / "rollbacks" / (self.commit[:12] + "-" + str(time.time_ns()))
        backup.mkdir(parents=True)
        original = self.pointer.read_bytes()
        prior = self.install.read_bytes()
        write(backup / "pointer.py", original)
        write(backup / "install.json", prior)
        pointer = ("# Waymark per-user release pointer v1\n__path__ = [" + ascii(str(self.source)) + "]\n").encode()
        pointer += (self.source / "__init__.py").read_bytes()
        check = "import waymark_browser as w;from waymark_browser import WaymarkClient;print(w.__version__)"
        try:
            write(self.pointer, pointer)
            require(run([sys.executable, "-c", check], self.home) == self.version, "SDK not on path")
            require(run([shutil.which("waymark"), "--version"], self.home) == "waymark-browser " + self.version,
                    "CLI not on path")
            require(self.identity()[0] == info["pid"], "Listener changed")
            write(self.install, self.manifest)
            routing.promote(self.home, self.port, expected=current)
        except BaseException:
            if ports(self.home)[0] == current:
                write(self.pointer, original)
                write(self.install, prior)
            raise
        return {**info, "previous": current, "backup": backup.name}

    def rollback(self):
        from waymark_browser import routing
        old = self.verify_stage()["old"]
        require(read(self.install) == self.manifest, "Not the active release")
        require(Path(get(old["port"], "/health")["appDir"]).resolve() == Path(old["app_dir"]).resolve(),
                "Former listener absent or changed")
        get(old["port"], "/readyz")
        # Keep the newer CLI: already admitted sessions still need its protocol.
        routing.promote(self.home, old["port"], expected=self.port)
        write(self.install, old)


def main():
    import msvcrt
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["plan", "stage", "start", "check", "admit", "rollback"])
    for name in ("version", "sha256", "commit"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--mode", choices=["desktop", "server"], required=True)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--deps", type=Path)
    opts = parser.parse_args()
    require(re.fullmatch(r"\d+\.\d+\.\d+", opts.version) and re.fullmatch("[a-f0-9]{40}", opts.commit)
            and re.fullmatch("[a-f0-9]{64}", opts.sha256), "Invalid release identity")
    release = Release(opts)
    with (release.home / "update.lock").open("r+b") as lock:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        if opts.action == "plan":
            print({"old": release.preflight()["port"], "new": release.port, "mode": opts.mode})
        elif opts.action == "stage":
            release.stage(opts.archive, opts.deps)
            print("Staged", release.app)
        else:
            sys.path.insert(0, str(release.source.parent))
            print(getattr(release, opts.action)())


if __name__ == "__main__":
    main()
