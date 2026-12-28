"""Register a project without putting a release name in the project (#385)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import uuid

from . import app, instance_files, run_files, service
from .client import Client, WaymarkError


def require(ok, message):
    if not ok:
        raise WaymarkError(message, code="USAGE")


def read(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8-sig"))
    require(isinstance(value, dict), f"{path} needs a JSON object.")
    return value


def directory(config: dict) -> Path:
    return Path(config["browser"]["userDataDir"]).parent.resolve()


def settings(args, root: Path):
    source = Path(args.adopt).expanduser().resolve() if args.adopt else None
    config = read(source) if source else {}
    server, browser = config.setdefault("server", {}), config.setdefault("browser", {})
    require(server.setdefault("port", args.port) == args.port, "The config has another port.")
    server.setdefault("host", "127.0.0.1")
    if args.headless:
        browser["headless"] = True
        browser.setdefault("openHomeOnStartup", False)
        if "HEADLESS" in config.get("environment", {}):
            config["environment"]["HEADLESS"] = "1"
    headless = browser.setdefault("headless", False)
    prefix = "" if headless else "electron-"
    base = source.parent if source else root
    data = (Path(args.data).expanduser().resolve() if args.data else
            (base / browser["userDataDir"]).resolve().parent if browser.get("userDataDir") else root / "data")
    require(not data.is_relative_to(app.home().resolve() / "releases"), "Keep project data outside releases.")
    for section, key, default in [
        (browser, "userDataDir", prefix + "profile"), (config, "settingsFile", prefix + "settings.json"),
        (config.setdefault("audit", {}), "directory", prefix + "audit"), (config, "taskDirectory", "tasks"),
        (config.setdefault("downloads", {}), "directory", "downloads"),
    ]:
        section[key] = str((base / section[key]).resolve() if section.get(key) else data / default)
    require(directory(config) == data, f"The adopted browser data is in {directory(config)}, not {data}.")
    return config


def available(port: int):
    sock = socket.socket()
    try:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        sock.bind(("127.0.0.1", port))
        return sock
    except OSError:
        sock.close()
        raise WaymarkError(f"Port {port} is already in use. Stop its program first; if it is a Waymark: waymark stop --port {port}", code="USAGE") from None


def launch(args, config: dict, file: Path, script: Path):
    release = app.find_app_dir(args.app_dir or app.remembered_app_dir())
    require(release, "Install Waymark with waymark setup first.")
    release = release.resolve()
    headless = config["browser"]["headless"]
    exe = shutil.which("node") if headless else app.electron_binary(release)
    entry = release / ("dist/index.js" if headless else "dist/app/electron-main.js")
    require(exe and entry.is_file(), f"Missing runtime or entry point in {release}.")
    env = dict(WAYMARK_CONFIG=str(file), WAYMARK_PORT=str(args.port), WAYMARK_INPROCESS="1",
               WAYMARK_ROLLOUT_BACKGROUND="1", WAYMARK_HOME=str(app.home().resolve()))
    if service.IS_WINDOWS:
        instance_files.write_launch_script(release, exe, entry, env, file.parent / "startup.log", script)
    else:
        exports = [f"export {key}={shlex.quote(value)}" for key, value in env.items()]
        command = shlex.join([str(exe), str(entry)])
        lines = ["#!/bin/sh", "set -e", "cd " + shlex.quote(str(release)), *exports,
                 "exec " + command + " >>" + shlex.quote(str(file.parent / "startup.log")) + " 2>&1"]
        instance_files.write(script, ("\n".join(lines) + "\n").encode())


def check_port(args, file: Path, script: Path):
    try:
        available(args.port).close()
    except WaymarkError as occupied:
        if args.command == "forget" or not file.is_file() or not script.is_file():
            raise
        # A stale registration is not proof that the listener belongs to it.
        client = Client(f"http://127.0.0.1:{args.port}", timeout=args.timeout, headers={"X-Waymark-Local-Settings": "1"})
        try:
            answer = client.api("restart")
            expected = Path(read(file)["browser"]["userDataDir"]).resolve()
            if not answer.get("ok") or Path(answer["userDataDir"]).resolve() != expected:
                raise occupied
        except (WaymarkError, OSError, ValueError, TypeError, KeyError, AttributeError):
            raise occupied from None


def label(port: int, name: str):
    file = app.home() / "instance-names.json"
    names = read(file) if file.exists() else {}
    if name:
        names[str(port)] = " ".join(name.split())[:40]  # NAME_LENGTH in src/core/instances.ts
    elif names.pop(str(port), None) is None:
        return
    instance_files.write(file, names)


def forget(port: int, file: Path, script: Path):
    require(file.is_file(), f"No registration at {port}.")
    data = directory(read(file))
    saved = file.parent / "backups" / ("forgotten-" + uuid.uuid4().hex)
    saved.mkdir(parents=True)
    if script.exists():
        script.rename(saved / script.name)
    file.rename(saved / file.name)
    label(port, "")
    targets = service.read().get("targets", [])
    if any(row["port"] == port for row in targets):
        service.remember(targets=[row for row in targets if row["port"] != port])
    print(f"Forgot {port}. Data kept at {data}; config saved at {saved / file.name}.")
    return 0


def register(args, file: Path, script: Path):
    config = settings(args, file.parent)
    data = directory(config)
    if file.exists() and script.exists():
        old = read(file)
        require(directory(old) == data, f"Port {args.port} already uses {directory(old)}, not {data}.")
        require(not args.adopt or config == old, "A different configuration is registered already.")
        require(not args.headless or old["browser"].get("headless"), "This instance has a window.")
        print(f"Instance {args.port} already registered. Data: {data}")
        return
    own = args.adopt and Path(args.adopt).resolve() == file
    require(not script.exists() and (not file.exists() or own), f"Incomplete instance at {file.parent}; check it first.")
    for other in file.parent.parent.glob("*/config.json"):
        if other.parent.name.isdigit() and other != file:
            profile = read(other).get("browser", {}).get("userDataDir")
            require(not profile or Path(profile).resolve().parent != data,
                    f"The data belongs to port {other.parent.name}.")
    with available(args.port):
        file.parent.mkdir(parents=True, exist_ok=True)
        previous = file.read_bytes() if own else None
        try:
            instance_files.write(file, config)
            launch(args, config, file, script)
            if args.name:
                label(args.port, args.name)
        except BaseException:
            script.unlink(missing_ok=True)
            if previous is None:
                file.unlink(missing_ok=True)
            else:
                instance_files.write(file, previous)
            raise
    print(f"Registered {args.port}. Data: {data}")


def run(args):
    require(args.port and 0 < args.port <= 65535, "Give --port N (1 to 65535).")
    script = service.launch_script(args.port).resolve()
    file = script.parent / "config.json"
    try:
        # Do not even create a lock file on a foreign listener.
        check_port(args, file, script)
        lock = run_files.Lock(app.home() / "update.lock")
        require(lock.take(), "An update is in progress.")
        try:
            if args.command == "forget":
                with available(args.port):
                    return forget(args.port, file, script)
            require(args.new or args.adopt, "Use --new or --adopt CONFIG with project settings.")
            register(args, file, script)
        finally:
            lock.free()
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        raise WaymarkError(f"Could not register port {args.port}: {error}", code="USAGE") from error
    url = f"http://127.0.0.1:{args.port}"
    print(f"Address: {url}\nMCP: {url}/mcp")
    return app.start(None, args.port, args.foreground, args.timeout, url, attended=not args.headless)
