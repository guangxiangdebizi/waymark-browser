"""What people have before an upgrade they have after it: a real old release, a real browser, the real script.

    python cli/tests/upgrade_e2e.py --to BUILT_RELEASE --from OLD_RELEASE [--from ANOTHER ...]

Windows only, headless, in a folder of its own; nothing in ~/.waymark is used but the old release's program. For each old
release it starts an instance the way people did, by a script that sets variables, gives it what an account
consists of, upgrades it from a shell with other variables, and compares everything the API says about its settings.
Then it starts the instance once more by launch.cmd alone, as a sign-in entry would. Two more of them, as the app with its
window, show what becomes of the windows.

An upgrade problem that reaches somebody (#174, #190, #208, #210, #215) belongs here as one more line.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import http.server
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from unittest.mock import patch
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "cli" / "src"))
import release_archive  # noqa: E402
import upgrade_windows as up  # noqa: E402
import windows_process  # noqa: E402
from waymark_browser.client import Client  # noqa: E402

start_record_skills = up.start_record.skills
OWN = {"WAYMARK_KEY_BACKEND": "file", "WAYMARK_PYTHON": sys.executable, "WAYMARK_HEADLESS": "1", "WAYMARK_SAFETY_MODE": "review-writes", "HTTPS_PROXY": "http://127.0.0.1:9"}
# What the shell of whoever runs the upgrade has. None of it may arrive.
CALLER = {"WAYMARK_KEY_BACKEND": "os-dpapi", "WAYMARK_SAFETY_MODE": "off", "WAYMARK_PORT": "1", "HTTPS_PROXY": "http://127.0.0.1:19", "HTTP_PROXY": "http://127.0.0.1:19", "NODE_OPTIONS": "--no-such-option"}
# Said about this moment and not about the instance: also where it leaves, which a service may refuse to say (#334) and which is kept nowhere (#342).
PASSING = {"moving", "settingsProvenance", "observedAt", "lastAppliedAt", "tabs", "openTabs", "health", "reason", "version", "description", "egress", "ip"}


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Site(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        if self.path == "/login":
            self.send_header("Set-Cookie", "sid=ok; Max-Age=86400; Path=/")
            self.send_header("Set-Cookie", "session=ok; Path=/")
        self.end_headers()
        cookies = self.headers.get("Cookie", "")
        self.wfile.write(f"<!doctype html><title>x</title><p>{'signed in' if 'sid=ok' in cookies else 'signed out'}, {'same session' if 'session=ok' in cookies else 'new session'}</p><input>".encode())


def differences(before, after, path=""):
    """Every value the old release told that the new one tells otherwise. What is new is no loss."""
    if isinstance(before, dict) and isinstance(after, dict):
        for key, value in before.items():
            if key in PASSING:
                continue
            if key not in after:
                yield f"{path}.{key}: gone"
            else:
                yield from differences(value, after[key], f"{path}.{key}")
    elif isinstance(before, list) and isinstance(after, list) and all(isinstance(item, dict) for item in before):
        names = [next((key for key in ("name", "id") if key in item), None) for item in before]
        for item, name in zip(before, names):
            other = next((found for found in after if name and found.get(name) == item[name]), None)
            if other is None:
                yield f"{path}[{item.get(name) if name else '?'}]: gone"
            else:
                yield from differences(item, other, f"{path}[{item[name]}]")
    elif before != after:
        yield f"{path}: {json.dumps(before, ensure_ascii=False)[:120]} -> {json.dumps(after, ensure_ascii=False)[:120]}"


class Lab:
    def __init__(self, old: Path, new: Path, site: str = "", new_packages: bool = False, home: Path | None = None):
        self.old, self.new, self.site, self.port, self.new_packages = old, new, site, free_port(), new_packages
        self.home = home or Path(tempfile.mkdtemp(prefix="wm-upgrade-e2e-")).resolve() / ".waymark"
        self.root = self.home / "instances" / str(self.port)
        self.config = self.root / "config.json"
        self.checks: list[tuple[str, bool, str]] = []

    def check(self, what, ok, detail=""):
        self.checks.append((what, bool(ok), str(detail)))
        print(("  ok    " if ok else "  FAIL  ") + what + ("" if ok else f": {detail}"), flush=True)

    def api(self, method, path, body=None):
        status, answer = up.call(self.port, method, path, body, timeout=60)
        up.require(status == 200, f"{method} {path}: HTTP {status} {json.dumps(answer)[:300]}")
        return answer

    def tool(self, name, **arguments):
        return Client(f"http://127.0.0.1:{self.port}", timeout=90, headers={"X-Waymark-Session": "upgrade-e2e"}).call(name, arguments)

    def command_line(self):
        """A Python of its own with the command line of the old release: the upgrade brings it along (#314), and the one of this computer is left alone."""
        python = self.home.parent / "python" / "Scripts" / "python.exe"
        subprocess.run([sys.executable, "-m", "venv", str(python.parents[1])], check=True, capture_output=True)
        version = up.rollout.read(self.old / "package.json")["version"]
        up.rollout.install_bundled_wheel(up.rollout.find_bundled_wheel(self.old, version), self.home, python_exe=str(python))
        up.rollout.write(self.home / "install.json", {"port": self.port, "app_dir": str(self.old), "release": "0" * 64, "commit": "0" * 40})
        new = up.rollout.read(self.new / "package.json")["version"]
        if (self.new / ".git").exists():  # an archive is made with one; one in a checkout is from the run before
            name, wheel = release_archive.build_pure_python_wheel(release_archive._git_tar_entries(self.new, "HEAD", ["cli", "skills"]))
            (self.new / "cli/dist").mkdir(parents=True, exist_ok=True)
            (self.new / "cli/dist" / Path(name).name).write_bytes(wheel)
        text = b"what the release before said\n"
        self.copy = self.home.parent / ".claude/skills/waymark-browser"
        self.copy.mkdir(parents=True)
        (self.copy / "SKILL.md").write_bytes(text)
        (self.copy / ".waymark-skill.json").write_text(json.dumps({"sha256": hashlib.sha256(text).hexdigest()}))
        return str(python), new

    def skills(self, home, *, python_exe, runner):
        """As in an upgrade, but for the copies in the home of this test, not those of the person at this computer."""
        return start_record_skills(home, python_exe=python_exe, runner=lambda command, root, **more: runner([*command, "--home", str(self.home.parent)], root, **more))

    def starts(self, python, version, result):
        same = (self.copy / "SKILL.md").read_bytes().replace(b"\r\n", b"\n") == (self.new / "skills/waymark-browser/SKILL.md").read_bytes().replace(b"\r\n", b"\n")
        self.check("after the upgrade: the copy of the skill that an agent reads is the new one (#383)", same and result.get("skills") == ["Claude Code"], result.get("skills"))
        said = subprocess.run([python, "-m", "waymark_browser", "--version"], capture_output=True, text=True, cwd=self.home).stdout.strip()
        record = up.rollout.read(self.home / "install.json")
        self.check("after the upgrade: `waymark start` and the command line are the new release", record["app_dir"] == str(self.new) and said == f"waymark-browser {version}", f"{record['app_dir']}, {said}")

    def start_old(self):
        """The way somebody started it who had to set variables: by a script of their own."""
        (self.root / "data").mkdir(parents=True)
        (self.home / "releases").mkdir()
        data = {"settingsFile": "settings.json", "taskDirectory": "tasks"}
        up.rollout.write(self.config, {**{key: str(self.root / "data" / value) for key, value in data.items()}, "server": {"host": "127.0.0.1", "port": self.port},
                                       "browser": {"userDataDir": str(self.root / "data/profile"), "openHomeOnStartup": False, "engine": "chrome", "ambientMouse": {"enabled": False}},
                                       "audit": {"directory": str(self.root / "data/audit")}, "ecosystem": {}})
        # In the file, as before 0.33 there was no other way. The account has the place of this computer: one that is measured gets a
        # guess from an old release on a day when no service answers (#318), and the new one rightly puts that right (#356).
        up.rollout.write(self.root / "data/settings.json", {"profiles": {"shop": {"label": "店铺", "geo": "host"}}})
        env = {**up.rollout.clean_env(), **OWN, "WAYMARK_CONFIG": str(self.config), "WAYMARK_PORT": str(self.port)}
        with (self.root / "old.log").open("wb") as log:
            subprocess.Popen([shutil.which("node"), str(self.old / "dist/index.js")], cwd=self.old, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=0x08000000)
        self.wait()

    def wait(self):
        return up.wait_for(lambda: up.call(self.port, "GET", "/readyz", timeout=4)[0] == 200 and up.call(self.port, "GET", "/health", timeout=4)[1], 90, f"nothing answers on {self.port}; see {self.root}")

    def furnish(self):
        self.api("POST", "/api/schedules", {"name": "daily 每日", "url": f"{self.site}/me", "profile": "shop", "time": "03:00", "timezone": "Asia/Shanghai", "days": [1, 2, 3, 4, 5, 6, 7], "enabled": True})
        self.api("POST", "/api/schedules", {"name": "paused 停用", "url": f"{self.site}/me", "profile": "shop", "time": "04:00", "timezone": "Asia/Shanghai", "days": [1], "enabled": False})  # has no next run (#281)
        self.tool("tabs", action="new", url=f"{self.site}/login", profile="shop")

    def facts(self):
        """What people set or have, as the API tells it."""
        schedules = [{key: item.get(key) for key in ("id", "name", "enabled", "url", "profile", "time", "timezone", "nextAt")} for item in self.api("GET", "/api/schedules")["items"]]
        status, secrets = up.call(self.port, "GET", "/api/secrets")
        settings = self.api("GET", "/api/settings")
        if (self.new / ".git").exists():
            settings.get("updates", {}).pop("check", None)  # a checkout follows its branch and asks for no newer version by itself; a release does
        return {"settings": settings, "shop": self.api("GET", "/api/profiles?profile=shop"), "schedules": schedules,
                "secrets": {key: secrets.get(key) for key in ("state", "backend", "keyId")} if status == 200 else {},
                "safety": up.call(self.port, "GET", "/api/safety")[1].get("mode")}

    def account(self):
        page = self.tool("tabs", action="new", url=f"{self.site}/me", profile="shop")
        text = json.dumps(self.tool("read", page=page["id"]) if isinstance(page, dict) and "id" in page else page, ensure_ascii=False)
        return next((word for word in ("signed in, same session", "signed in, new session", "signed out") if word in text), text[:200])

    def environment(self):
        found = windows_process.environment(self.api("GET", "/health")["pid"]) or {}
        return {key: found.get(key) for key in OWN}, found

    def run(self):
        # The step before this script, `rollout_windows.py stage --deps OLD`. A release with new packages has to tell people where to get them.
        other = up.rollout.other_packages(self.new, self.old)
        self.check("staging can take the packages of the old release", not other or self.new_packages, f"{len(other)} differ: {', '.join(other[:5])}")
        self.start_old()
        self.furnish()
        time.sleep(12)  # sealed cookies are kept every ten seconds
        before = self.facts()
        python, version = self.command_line()
        upgrade = up.Upgrade(self.port, self.new, home=self.home, python_exe=python)
        with patch.dict(os.environ, CALLER), patch.object(up.start_record, "skills", self.skills):
            result = upgrade.apply()
        self.starts(python, version, result)
        self.check("the plan names the settings the process had", set(result["environment"]) >= {"KEY_BACKEND", "PYTHON", "HEADLESS", "SAFETY_MODE"}, result["environment"])
        self.compare("after the upgrade", before)
        old_browser = [item["result"] for item in result["browsers"]]
        print(f"  browsers: {old_browser}, down {result['downSeconds']} s")
        # The computer restarts: only launch.cmd is left, and whoever runs it has nothing set.
        self.quit()
        before = self.facts_before_quit
        with patch.dict(os.environ, {key: "" for key in CALLER}):
            subprocess.Popen(["cmd.exe", "/d", "/c", str(self.root / "launch.cmd")], env=up.rollout.clean_env(), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, creationflags=0x08000000)
        self.wait()
        self.compare("started by launch.cmd alone", before)

    def quit(self):
        time.sleep(12)
        self.facts_before_quit = self.facts()
        pid = self.api("GET", "/health")["pid"]
        self.api("POST", "/api/restart/quit", {"force": True})
        up.wait_for(lambda: up.process_gone(pid), 60, "it does not close")

    def compare(self, when, before):
        has, everything = self.environment()
        self.check(f"{when}: the settings and the exit of the instance", has == OWN, {key: value for key, value in has.items() if value != OWN[key]})
        self.check(f"{when}: nothing of the caller's", not any(everything.get(key) == value for key, value in CALLER.items()), "")
        account = self.account()
        self.check(f"{when}: signed in", account.startswith("signed in"), account)
        lost = list(differences(before, self.facts()))  # with the browser open, so that its device is compared as well
        self.check(f"{when}: every setting, profile, device, schedule and key", not lost, "; ".join(lost))

    def stop(self):
        with contextlib.suppress(RuntimeError, OSError):
            status, health = up.call(self.port, "GET", "/health", timeout=4)
            if status:
                up.call(self.port, "POST", "/api/restart/quit", {"force": True})
                with contextlib.suppress(RuntimeError):
                    up.wait_for(lambda: up.process_gone(health["pid"]), 30, "")
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(health["pid"])], capture_output=True)

    def close(self):
        self.stop()
        # Only browsers of this lab have its folder on their command line.
        for item in windows_process.running():
            if str(self.home) in (item.get("command") or ""):
                subprocess.run(["taskkill", "/F", "/PID", str(item["pid"])], capture_output=True)
        time.sleep(1)
        if all(ok for _, ok, _ in self.checks) and self.checks:
            shutil.rmtree(up.extended(self.home.parent), ignore_errors=True)
        else:
            print(f"  kept for a look: {self.home.parent}")


class AppLab(Lab):
    """The app with its window. Up to 0.38 each had one at all times; from 0.39 on all Waymarks of a computer have one (#338)."""

    def start_old(self, window="front"):
        """`window`: how it comes from 0.39 on; an older release does not ask."""
        (self.root / "data").mkdir(parents=True)
        up.rollout.write(self.config, {"settingsFile": str(self.root / "data/electron-settings.json"), "taskDirectory": str(self.root / "data/tasks"), "server": {"host": "127.0.0.1", "port": self.port},
                                       "browser": {"userDataDir": str(self.root / "data/profile"), "openHomeOnStartup": False, "headless": True, "ambientMouse": {"enabled": False}}, "audit": {"directory": str(self.root / "data/audit")}, "ecosystem": {}})
        env = {**up.rollout.clean_env(), "WAYMARK_KEY_BACKEND": "file", "WAYMARK_HOME": str(self.home), "WAYMARK_CONFIG": str(self.config), "WAYMARK_PORT": str(self.port), "WAYMARK_INPROCESS": "1", "WAYMARK_ROLLOUT_BACKGROUND": "1", "WAYMARK_START_WINDOW": window}
        with (self.root / "old.log").open("wb") as log:
            subprocess.Popen([str(self.old / "node_modules/electron/dist/electron.exe"), str(self.old / "dist/app/electron-main.js")], cwd=self.old, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log)
        self.wait()

    def window(self):
        """What the page in the window itself is told: a window that is away gets no list of the others."""
        with urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{self.port}/api/instances", headers={"X-Waymark-Window": "1"}), timeout=10) as answer:
            return "away" not in json.loads(answer.read())

    def upgrade(self):
        # Where nobody is signed in to the desktop, as in a service, no window is expected. This lab stands for a desktop.
        upgrade = up.Upgrade(self.port, self.new, home=self.home, describe=lambda pid: {**windows_process.describe(pid), "session": 1})
        with patch.object(up.windows_firewall, "prepare_if_windows", lambda *_: None):  # the firewall is that of this computer
            return upgrade.apply()

    def browsers(self):
        """The browsers that this app drives, not the one it is itself."""
        return sorted(item["pid"] for item in windows_process.running() if f"--user-data-dir={self.root}" in (item.get("command") or "") and "--type=" not in item["command"])

    def write_letter(self):
        self.letter = self.tool("tabs", action="new", url=f"{self.site}/letter")["id"]
        self.tool("evaluate", page=self.letter, expression="document.querySelector('input').value = 'half a letter'; 1")
        self.writing = self.browsers()

    def check_letter(self, when):
        """#496: an update leaves the browser of the app open, so nobody has to send or save what is typed in it before."""
        there = self.tool("evaluate", page=self.letter, expression="document.querySelector('input').value")["result"]
        self.check(f"{when}: what was typed in a tab in Chrome is still there, in the same browser", there == "half a letter" and self.browsers() == self.writing, f"{there!r}, {self.browsers()} after {self.writing}")

    def run(self):
        second = AppLab(self.old, self.new, self.site, home=self.home)
        stays = (self.old / "dist/app/strip.js").is_file()  # an older release closes its browsers and refuses while something is typed
        shared = [int(part) for part in up.rollout.read(self.old / "package.json")["version"].split(".")[:2]] >= [0, 39]
        try:
            self.start_old()
            second.start_old("none")
            if stays:
                second.write_letter()
            self.upgrade()
            self.check("the window of the app is there after the upgrade", self.settles(self.window))
            with patch.object(up, "missing", lambda *_: ["something, says this test"]), contextlib.suppress(RuntimeError):
                second.upgrade()
            self.check("a failed upgrade: the old release runs as before, and the other one keeps its window", second.api("GET", "/health")["version"] == up.rollout.read(self.old / "package.json")["version"] and self.window())
            if stays:
                second.check_letter("a failed upgrade")
            second.upgrade()
            if stays:
                second.check_letter("the upgrade")
            keeps, away = (self, second) if shared else (second, self)
            self.check("one window afterwards: " + ("that of the one that had it" if shared else "two had one each, and it is that of the last"),
                       keeps.settles(keeps.window) and away.settles(lambda: not away.window()), f"first {self.window()}, second {second.window()}")
            second.quit()
            # As an agent or a job starts it (#360), from a shell with settings and an exit of its own.
            shell = {**up.rollout.clean_env(), **CALLER, "WAYMARK_HOME": str(self.home), "PYTHONPATH": str(ROOT / "cli" / "src")}
            done = subprocess.run([sys.executable, "-m", "waymark_browser", "start", "--port", str(second.port)], env=shell, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=200)
            time.sleep(5)
            has = windows_process.environment(second.api("GET", "/health")["pid"]) or {}
            self.check("`waymark start --port` starts that instance and no other, and no window comes up for an agent",
                       has.get("WAYMARK_CONFIG") == str(second.config) and not has.get("HTTPS_PROXY") and not second.window(), f"{has.get('WAYMARK_CONFIG')}, {has.get('HTTPS_PROXY')}, window {second.window()}: {done.stdout}{done.stderr}")
        finally:
            second.stop()
            self.checks += second.checks

    @staticmethod
    def settles(check):
        with contextlib.suppress(RuntimeError):
            return up.wait_for(check, 20, "")
        return False

    def quit(self):
        pid = self.api("GET", "/health")["pid"]
        self.api("POST", "/api/restart/quit", {"force": True})
        up.wait_for(lambda: up.process_gone(pid), 60, "it does not close")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--to", type=Path, required=True)
    parser.add_argument("--from", dest="old", type=Path, action="append", required=True)
    parser.add_argument("--new-packages", action="store_true", help="the release needs other packages than the old ones have, and its notes say where to get them")
    opts = parser.parse_args()
    site = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    failed = 0
    for old, kind in ((old, kind) for old in opts.old for kind in (Lab, AppLab)):
        print(f"{old.name} -> {opts.to.resolve().name}{', the app with its window' if kind is AppLab else ''}", flush=True)
        lab = kind(old.resolve(), opts.to.resolve(), f"http://127.0.0.1:{site.server_port}", opts.new_packages)
        try:
            lab.run()
        except Exception as error:  # noqa: BLE001 - one release that fails says nothing about the next
            lab.check("no step fails", False, f"{type(error).__name__}: {error}")
        finally:
            lab.close()
        failed += sum(not ok for _, ok, _ in lab.checks)
    print("FAILED" if failed else "PASSED")
    raise SystemExit(1 if failed else 0)


if __name__ == "__main__":
    main()
