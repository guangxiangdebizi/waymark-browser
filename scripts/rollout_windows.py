"""Side-by-side updates of an existing, managed Windows Waymark installation.

    python scripts/rollout_windows.py stage --tag v0.40.2 --port 9600 --mode desktop --deps OLD_APP_FOLDER
    python scripts/rollout_windows.py start|check|admit|rollback --tag v0.40.2 --port 9600 --mode desktop

Version, commit and checksum come from what the release published: --tag downloads the archive with its SHA256SUMS.txt and
build-manifest.json, --archive takes one that lies beside them. --version, --commit and --sha256 are only compared with these,
unless --allow-unverified says that there are none.

Each invocation takes the user-level deploy lock. Stage and start are separate
so a desktop can start in the interactive session. Only admit changes routing.
"""
from __future__ import annotations

import argparse
import contextlib
import ctypes
from datetime import datetime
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

sys.path.insert(0, str(Path(__file__).resolve().parent))
from release_archive import verify_release  # noqa: E402
import registered_clients  # noqa: E402
import staged_release  # noqa: E402
import release_prune  # noqa: E402
import windows_process  # noqa: E402
import windows_firewall  # noqa: E402

CREATE_NEW_PROCESS_GROUP = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
CREATE_BREAKAWAY_FROM_JOB = 0x01000000
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
# Not DETACHED_PROCESS: without a console of its own the start script cannot switch to UTF-8, and cmd then reads a folder
# such as C:\Users\Jörg in the code page of the computer, does not find it, and ends before Waymark or its log begins.
BREAKAWAY_FLAGS = CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW
from release_archive import _load  # noqa: E402

_files = _load("waymark_instance_files", Path(__file__).resolve().parents[1] / "cli/src/waymark_browser/instance_files.py")
PROXY_VARIABLES, CLEAN_ENV_PREFIXES = _files.PROXY_VARIABLES, _files.CLEAN_ENV_PREFIXES
write, write_launch_script, startup_logs = _files.write, _files.write_launch_script, _files.startup_logs
beside, switching = _files.beside, _files.switching
IDENTITY = ("version", "commit", "sha256")


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def get(port, path):
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=4)) as conn:
        conn.request("GET", path)
        response = conn.getresponse()
        require(response.status == 200, f"{port}{path}: HTTP {response.status}")
        data = json.loads(response.read())
        require(data.get("ok") is True, f"{port}{path}: not ready")
        return data


def clean_env():
    return {k: v for k, v in os.environ.items() if not k.upper().startswith(CLEAN_ENV_PREFIXES)}


def ports(home):
    uri = (home / "rollout.sqlite").as_uri() + "?mode=ro"
    with contextlib.closing(sqlite3.connect(uri, uri=True)) as db:
        db.execute("BEGIN")
        current, = db.execute("SELECT port FROM current WHERE id=1").fetchone()
        return current, dict(db.execute("SELECT port, COUNT(*) FROM pins GROUP BY port"))


def other_packages(app, deps):
    """Where the node_modules of two releases differ. The entry "" of a lockfile is the app itself: its version or the
    Node.js it needs say nothing about what is installed."""
    new, old = ({path: package for path, package in read(folder / "package-lock.json")["packages"].items() if path} for folder in (app, deps))
    return sorted(path for path in new.keys() | old.keys() if new.get(path) != old.get(path))


def run(command, root, **kwargs):
    return subprocess.check_output(command, cwd=root, env=clean_env(), text=True, timeout=180, **kwargs).strip()


def installed_cli(cwd, *, python_exe: str = sys.executable, runner=run) -> Path | None:
    """The waymark_browser/__init__.py that this Python imports, wherever it is installed; None when it has none (#210)."""
    code = "import importlib.util as u; s = u.find_spec('waymark_browser'); print(s.origin if s and s.origin else '')"
    found = runner([python_exe, "-X", "utf8", "-c", code], cwd, encoding="utf-8")
    return Path(found) if found else None


def current_session_id() -> int | None:
    if os.name != "nt":
        return None
    try:
        sid = ctypes.c_ulong(0)
        if ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(sid)):
            return int(sid.value)
    except (AttributeError, OSError):
        return None
    return None


def find_bundled_wheel(app: Path, version: str) -> Path | None:
    dist_dir = app / "cli" / "dist"
    exact = dist_dir / f"waymark_browser-{version}-py3-none-any.whl"
    if exact.is_file():
        return exact
    if dist_dir.is_dir():
        matches = sorted(dist_dir.glob(f"waymark_browser-{version}-*.whl"))
        if matches:
            return matches[0]
    return None


def install_bundled_wheel(
    wheel: Path, cwd: Path, *, python_exe: str = sys.executable, user_site: bool = False, runner=run
) -> list[str]:
    in_venv = sys.prefix != getattr(sys, "base_prefix", sys.prefix)
    cmd = [
        python_exe, "-m", "pip", "install",
        "--no-index", "--no-deps", "--no-build-isolation", "--force-reinstall", "--disable-pip-version-check",
    ]
    if user_site and not in_venv:
        cmd.append("--user")
    cmd.append(str(wheel))
    runner(cmd, cwd)
    return cmd


def _ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _launch_via_wmi(script: Path, cwd: Path, *, runner=subprocess.run) -> None:
    cmd_line = f"cmd.exe {_words_for(script)}"
    ps = (
        "$hidden = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; "
        "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create "
        f"-Arguments @{{ CommandLine = {_ps_quote(cmd_line)}; CurrentDirectory = {_ps_quote(str(cwd))}; ProcessStartupInformation = $hidden }}; "
        "if (-not $r -or $r.ReturnValue -ne 0) { exit 1 }"
    )
    done = runner(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], capture_output=True, text=True, errors="replace", timeout=30)
    require(done.returncode == 0, f"Win32_Process.Create failed: {done.stderr.strip() or done.stdout.strip()}")


# HRESULTs of Get-ScheduledTaskInfo.LastTaskResult (winerror.h, SCHED_S_*).
TASK_RUNNING, TASK_NEVER_RAN, TASK_QUEUED = 0x41301, 0x41303, 0x41325
# Windows 10 1809, the first one whose conhost keeps a console without a window.
WINDOWLESS_CONSOLE_BUILD = 17763


def _task_result(output: str, user: str) -> None:
    """Raise what Task Scheduler says went wrong: the task was not started, or its command has already ended. `output`: result and state of the task."""
    words = (output.strip().splitlines() or [""])[-1].split()
    result = int(words[0]) if words and words[0].lstrip("-").isdigit() else None
    require(result not in (TASK_NEVER_RAN, TASK_QUEUED),
            f"Task Scheduler did not start it as {user} (result 0x{result or 0:X}); that account must be signed in to the Windows desktop")
    require(result in (None, 0, TASK_RUNNING), f"started as {user}, it ended at once with code {(result or 0) & 0xFFFFFFFF:#x}")
    # conhost answers 0 whatever ended in it. That the task is over says the same.
    require(result != 0 or words[1:] != ["Ready"], f"started as {user}, it ended at once")


def _words_for(script: Path) -> str:
    """cmd takes a path with & or a bracket apart, unless it is told that the outer quotes are only there for it (/s)."""
    return f'/d /s /c ""{script}""'


def _launch_via_scheduled_task(script: Path, cwd: Path, *, interactive: bool, task_name: str, user: str | None = None, runner=subprocess.run) -> None:
    # conhost writes the quotes anew, so here the script is named from its folder. The whole path is for whoever looks for it in the list of processes.
    arg_str = f'/d /c .\\{script.name} "{script}"'
    user_id = _ps_quote(user) if user else "$env:USERNAME"
    principal = (
        f"$principal = New-ScheduledTaskPrincipal -UserId {user_id} -LogonType Interactive; "
        "$regArgs.Principal = $principal; "
    ) if interactive else ""
    ps = (
        "$ErrorActionPreference = 'Stop'; "
        # On the desktop a task gets a console of its own: a black window on the taskbar for as long as Waymark runs (#366).
        f"$run = @{{ Execute = 'cmd.exe'; Argument = {_ps_quote(arg_str)} }}; "
        f"if ([Environment]::OSVersion.Version.Build -ge {WINDOWLESS_CONSOLE_BUILD}) {{ $run = @{{ Execute = 'conhost.exe'; Argument = '--headless cmd.exe ' + $run.Argument }} }}; "
        f"$action = New-ScheduledTaskAction @run -WorkingDirectory {_ps_quote(str(script.parent))}; "
        "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0); "
        f"$regArgs = @{{ TaskName = {_ps_quote(task_name)}; Action = $action; Settings = $settings; Force = $true }}; "
        f"{principal}"
        "try { Register-ScheduledTask @regArgs | Out-Null; "
        f"Start-ScheduledTask -TaskName {_ps_quote(task_name)}; "
        # Two seconds: time to start, and for a script that cannot even open its log to end.
        "Start-Sleep -Seconds 2; "
        f"$found = @{{ TaskName = {_ps_quote(task_name)}; ErrorAction = 'SilentlyContinue' }}; "
        "'{0} {1}' -f (Get-ScheduledTaskInfo @found).LastTaskResult, (Get-ScheduledTask @found).State } "
        f"finally {{ Unregister-ScheduledTask -TaskName {_ps_quote(task_name)} -Confirm:$false -ErrorAction SilentlyContinue }}"
    )
    done = runner(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], capture_output=True, text=True, errors="replace", timeout=30)
    require(done.returncode == 0, f"ScheduledTask launch failed: {done.stderr.strip() or done.stdout.strip()}")
    _task_result(done.stdout, user or "this account")


def launch_detached(
    script: Path,
    cwd: Path,
    env: dict[str, str],
    *,
    desktop: bool,
    session_id: int | None = None,
    popen=subprocess.Popen,
    wmi_launcher=_launch_via_wmi,
    task_launcher=_launch_via_scheduled_task,
    task_name: str | None = None,
    user: str | None = None,
) -> str:
    """Start `script` so that it outlives this process. `user`: the signed-in account it has to run as, with the rights of its desktop."""
    sid = current_session_id() if session_id is None else session_id
    tname = task_name or f"WaymarkRollout-{os.getpid()}-{time.time_ns()}"
    if user:
        # Only Task Scheduler starts a process as someone else, in the session they are signed in to, without a password. It is
        # also what starts one without administrator rights from a process that has them.
        task_launcher(script, cwd, interactive=True, task_name=tname, user=user)
        return "scheduled_task_interactive"
    if desktop and sid == 0:
        task_launcher(script, cwd, interactive=True, task_name=tname)
        return "scheduled_task_interactive"
    try:
        popen(
            f'"{os.environ.get("ComSpec", "cmd.exe")}" {_words_for(script)}',
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            close_fds=True,
            creationflags=BREAKAWAY_FLAGS,
        )
        return "breakaway"
    except OSError as err:
        if not (isinstance(err, PermissionError) or getattr(err, "winerror", None) == 5):
            raise
        try:
            wmi_launcher(script, cwd)
            return "wmi"
        except (OSError, RuntimeError, subprocess.SubprocessError):
            task_launcher(script, cwd, interactive=desktop, task_name=tname)
            return "scheduled_task"


def _parse_started_at(value: str) -> float | None:
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


@contextlib.contextmanager
def new_release(target: Path):
    """Where a release is built: a folder that gets its name when everything in here went well, so whatever has the name of a release is whole.

    What an interrupted build left, some hundred MB each time, goes first. The caller holds the deploy lock."""
    for part in release_prune.interrupted(target.parent):
        release_prune.remove_tree(part)
    with beside(target.parent, release_prune.STAGING) as temp:
        yield temp / "app"
        (temp / "app").rename(target)


def unpack_source(archive: Path, app: Path, version: str) -> None:
    """Extract a checked Waymark archive into a new folder, without touching any running instance."""
    with zipfile.ZipFile(archive) as bundle:
        require(len(bundle.namelist()) == len(set(bundle.namelist())), "Duplicate entries")
        for name in bundle.namelist():
            require((app / name).resolve().is_relative_to(app) and ":" not in name, "Unsafe archive name")
        app.mkdir()
        bundle.extractall(app)
    require(not (app / "data").exists() and not (app / "config/local.json").exists(),
            "Release must not contain local settings")
    require(read(app / "package.json")["version"] == version, "Version mismatch")


def build_stage(app: Path, deps: Path, version: str) -> None:
    """Build with matching local dependencies and check the staged command line."""
    other = other_packages(app, deps)
    require(not other, f"{deps} has other packages than {version} needs: {', '.join(other[:3])}. --deps takes a folder with the same ones")
    modules = (deps / "node_modules").resolve(strict=True)
    # Copy only dependencies; never share live Chrome or Electron data across generations.
    shutil.copytree(modules, app / "node_modules", ignore=shutil.ignore_patterns(".cache"))
    compile_stage(app, version)


def compile_stage(app: Path, version: str) -> None:
    """Build a release that has its packages, and check the command line in it."""
    node = shutil.which("node")
    run([node, "node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], app)
    run([node, "scripts/copy-app-assets.mjs"], app)
    installed = run([sys.executable, "-m", "waymark_browser", "--version"], app / "cli/src")
    require(installed == "waymark-browser " + version, "Wrong staged CLI")


class Release:
    def __init__(self, opts):
        self.home = Path.home() / ".waymark"
        self.install = self.home / "install.json"
        self.port = opts.port
        self.version = opts.version
        self.sha = opts.sha256
        self.commit = opts.commit
        self.mode = opts.mode
        self.allow_downgrade = getattr(opts, "allow_downgrade", False)
        self.allow_unverified = getattr(opts, "allow_unverified", False)
        self.app = self.home / "releases" / f"{self.version}-{self.commit[:12]}"
        self.record = self.app / "deployment.json"
        self.process = self.app / "launched.json"
        self.source = self.app / "cli" / "src" / "waymark_browser"
        self.manifest = dict(port=self.port, release=self.sha, commit=self.commit, app_dir=str(self.app))

    def preflight(self):
        old = read(self.install)
        current, pins = ports(self.home)
        require(current == old["port"], "install/ledger disagree")
        require(1024 <= self.port <= 65535, "Invalid port")
        require(self.port not in pins and self.port != current, "Refusing a reserved port")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", self.port))
        return old

    def verify_published(self, archive):
        """The release files beside the archive must vouch for exactly this version and commit. False: there are none, and that was allowed."""
        beside = [name for name in (staged_release.SUMS, staged_release.MANIFEST) if archive.with_name(name).exists()]
        if not beside and self.allow_unverified:
            return False  # a build of this machine: --sha256 and --commit are the operator's own statement
        found = staged_release.archive_identity(archive)
        require((found["version"], found["commit"], found["sha256"]) == (self.version, self.commit, self.sha), f"{staged_release.MANIFEST} describes another build")
        return True

    def stage(self, archive, deps):
        require(hashlib.sha256(archive.read_bytes()).hexdigest() == self.sha, "Archive digest mismatch")
        verified = self.verify_published(archive)
        if self.record.exists():
            self.verify_stage()
            return
        old = self.preflight()
        verify_release.refuse_downgrade(read(Path(old["app_dir"]) / "package.json")["version"], self.version, self.allow_downgrade)
        require(not self.app.exists(), f"{self.app} is there without a record of its stage: one that an earlier release left unfinished, or a folder of your own. Look at it and remove it, then stage again")
        with new_release(self.app) as app:
            unpack_source(archive, app, self.version)
            build_stage(app, deps, self.version)
            if verified:
                staged_release.keep(archive, app)
            write(app / self.record.name, dict(new=self.manifest, old=old, mode=self.mode, version=self.version, verified=verified))

    def verify_stage(self):
        record = read(self.record)
        require(record["new"] == self.manifest and record["mode"] == self.mode
                and record["version"] == self.version, "Different staged build")
        return record

    def _probe_new_listener(self, launch_started: float) -> dict:
        info = get(self.port, "/health")
        require(
            isinstance(info.get("pid"), int) and info["pid"] > 0
            and info.get("version") == self.version
            and Path(info["appDir"]).resolve() == self.app.resolve()
            and bool(info.get("startedAt")),
            "Wrong listener",
        )
        started_ts = _parse_started_at(str(info["startedAt"]))
        if started_ts is not None:
            require(started_ts >= launch_started - 60, "Stale listener timestamp")
        get(self.port, "/readyz")
        return info

    def start(self, *, timeout_s: int = 60, poll_interval: float = 1.0, launcher=launch_detached):
        record = self.verify_stage()
        if self.process.exists():
            return self.check()
        require(self.preflight() == record["old"], "Existing installation changed")
        if record.get("verified"):  # still what was staged: nothing was edited or half copied since
            staged_release.check(self.app)
        desktop = self.mode == "desktop"
        cfg = read(self.app / "config/electron.json") if desktop else {"browser": {}}
        cfg["browser"].update(openHomeOnStartup=False, headless=not desktop)
        cfg["server"] = {"host": "127.0.0.1", "port": self.port}
        write(self.app / "rollout.json", cfg)
        exe = self.app / "node_modules/electron/dist/electron.exe" if desktop else shutil.which("node")
        entry = self.app / ("dist/app/electron-main.js" if desktop else "dist/index.js")
        env = dict(clean_env(), WAYMARK_CONFIG="./rollout.json", WAYMARK_PORT=str(self.port),
                   WAYMARK_INPROCESS="1", WAYMARK_ROLLOUT_BACKGROUND="1")
        script = write_launch_script(self.app, exe, entry, env, self.app / "startup.log")
        # #190: rules for the new electron.exe before it first opens a socket, so Windows has nothing to ask.
        firewall = windows_firewall.prepare_if_windows(self.app, Path(record["old"]["app_dir"])) if desktop else None
        launch_started = time.time()
        launch_kind = launcher(script, self.app, env, desktop=desktop)
        deadline = time.monotonic() + timeout_s
        while True:
            try:
                info = self._probe_new_listener(launch_started)
                write(self.process, {"pid": info["pid"], "startedAt": info["startedAt"], "launcher": launch_kind, **({"firewall": firewall} if firewall else {})})
                break
            except (OSError, RuntimeError, http.client.HTTPException):
                if time.monotonic() >= deadline:
                    raise RuntimeError("New listener did not become healthy; inspect the newest startup*.log") from None
                time.sleep(poll_interval)
        return self.check()

    def identity(self):
        info = get(self.port, "/health")
        launched = read(self.process)
        require(
            info.get("pid") == launched.get("pid")
            and (not launched.get("startedAt") or info.get("startedAt") == launched.get("startedAt"))
            and info.get("version") == self.version
            and Path(info["appDir"]).resolve() == self.app.resolve()
            and bool(info.get("startedAt")),
            "Wrong listener",
        )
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

    def writable_cli(self) -> Path:
        """The installed CLI, which this step replaces. Asked before anything changes; staging and starting do not need it."""
        pointer = installed_cli(self.home)
        require(pointer is not None, f"{sys.executable} has no waymark-browser. Install it for this Python (pip install waymark-browser), or run this with the Python that has it; nothing was changed")
        try:
            with tempfile.TemporaryFile(dir=pointer.parent):
                pass
        except PermissionError:
            raise RuntimeError(f"The command line in {pointer.parent} belongs to all users of this computer: run this step as administrator; nothing was changed") from None
        return pointer

    def _install_release_cli(self, pointer: Path) -> None:
        wheel = find_bundled_wheel(self.app, self.version)
        if wheel is not None:
            try:
                install_bundled_wheel(wheel, self.home, python_exe=sys.executable, user_site=pointer.is_relative_to(site.getusersitepackages()))
                return
            except (OSError, subprocess.SubprocessError):
                pass
        text = ("# Waymark per-user release pointer v1\n__path__ = [" + ascii(str(self.source)) + "]\n").encode()
        write(pointer, text + (self.source / "__init__.py").read_bytes())

    def admit(self):
        from waymark_browser import routing
        from waymark_browser.win_shim import ensure_waymark_command
        record = self.verify_stage()
        info = self.check()
        old = record["old"]
        current, pins = ports(self.home)
        if current == self.port and read(self.install) == self.manifest:
            return info
        require(current == old["port"] and self.port not in pins and read(self.install) == old,
                "Routing or installation changed during staging")
        pointer = self.writable_cli()
        backup = self.home / "rollbacks" / (self.commit[:12] + "-" + str(time.time_ns()))
        backup.mkdir(parents=True)
        original = pointer.read_bytes()
        prior = self.install.read_bytes()
        write(backup / "pointer.py", original)
        write(backup / "install.json", prior)
        check = "import waymark_browser as w;from waymark_browser import WaymarkClient;print(w.__version__)"
        try:
            self._install_release_cli(pointer)
            require(run([sys.executable, "-c", check], self.home) == self.version, "SDK not on path")
            waymark_cmd, _ = ensure_waymark_command(python_exe=sys.executable)
            require(waymark_cmd is not None, "CLI not on path")
            require(run([waymark_cmd, "--version"], self.home) == "waymark-browser " + self.version,
                    "CLI not on path")
            require(self.identity()[0] == info["pid"], "Listener changed")
            write(self.install, self.manifest)
            routing.promote(self.home, self.port, expected=current)
        except BaseException:
            if ports(self.home)[0] == current:
                write(pointer, original)
                write(self.install, prior)
            raise
        return {**info, "previous": current, "backup": backup.name, **registered_clients.left_at(self.home, current, self.port)}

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
        return {"port": old["port"], "previous": self.port, **registered_clients.left_at(self.home, self.port, old["port"])}


def appdir_on(port):
    """The folder the Waymark on a port runs from; None when nobody or something else answers."""
    try:
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=4)) as conn:
            conn.request("GET", "/health")
            return json.loads(conn.getresponse().read()).get("appDir")
    except (OSError, ValueError, AttributeError, http.client.HTTPException):
        return None


def in_use(home: Path) -> dict:
    """What `release_prune.prune` asks to find out which releases something needs. The caller holds the deploy lock."""
    current, pins = ports(home) if (home / "rollout.sqlite").is_file() else (None, {})
    return {"processes": windows_process.running, "starters": windows_process.starters, "answering": appdir_on,
            # What this Python imports, and what its user's other environments may: either can point into a release.
            "pointers": [installed_cli(home), Path(site.getusersitepackages()) / "waymark_browser" / "__init__.py"],
            "routed": [port for port in (current, *pins) if port]}


def prune(argv, *, home=None, lock=None, **known):
    """Remove old releases. Needs no release identity: it is about the ones that are there."""
    parser = argparse.ArgumentParser(prog="rollout_windows.py prune", description=release_prune.__doc__)
    parser.add_argument("--keep", type=int, default=2, metavar="N", help="how many of the newest releases and rollback records stay, beside those in use (default 2)")
    parser.add_argument("--dry-run", action="store_true", help="only say what would be removed")
    opts = parser.parse_args(argv)
    home = home or Path.home() / ".waymark"
    with (lock or deploy_lock)(home):
        result = release_prune.prune(home, opts.keep, dry_run=opts.dry_run, **{**in_use(home), **known})
    print(release_prune.report(result))
    return 1 if result["failed"] else 0


@contextlib.contextmanager
def deploy_lock(home):
    import msvcrt
    with (home / "update.lock").open("r+b") as lock:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        yield


def main():
    if sys.argv[1:2] == ["prune"]:
        raise SystemExit(prune(sys.argv[2:]))
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, epilog="prune --keep N removes old releases: see `rollout_windows.py prune --help`.")
    parser.add_argument("action", choices=["plan", "stage", "start", "check", "admit", "rollback"])
    parser.add_argument("--tag", help="the published release, vX.Y.Z")
    for name in IDENTITY:
        parser.add_argument("--" + name, help="has to agree with what the release published")
    parser.add_argument("--allow-unverified", action="store_true", help="stage an archive that has no SHA256SUMS.txt; needs --version, --commit and --sha256")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--mode", choices=["desktop", "server"], required=True)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--deps", type=Path)
    parser.add_argument("--allow-downgrade", action="store_true", help="stage a release older than the installed one")
    opts = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="waymark-release-") as temp:
        try:
            resolve(opts, Path(temp), Path.home() / ".waymark")
            act(opts)
        except staged_release.Refused as error:
            raise SystemExit(f"Nothing was changed: {error}") from None


def to_stage(opts, temp: Path, fetch) -> dict:
    """What the release files say about the archive to stage. The archive itself goes into opts."""
    require(opts.deps, "stage needs --deps, an app folder with the same dependencies")
    require(bool(opts.tag) != bool(opts.archive), "stage needs either --tag, a published release, or --archive, a file beside its SHA256SUMS.txt and build-manifest.json")
    opts.archive = (opts.archive or fetch(opts.tag, temp)).resolve()
    own = {name: getattr(opts, name) for name in IDENTITY}
    if opts.allow_unverified and not any(opts.archive.with_name(name).exists() for name in (staged_release.SUMS, staged_release.MANIFEST)):
        require(all(own.values()), "--allow-unverified needs --version, --commit and --sha256: nothing else says what this archive is")
        return own
    return staged_release.archive_identity(opts.archive)


def was_staged(opts, home: Path) -> dict:
    """What `stage` wrote down about the release that the later steps name by its tag or version."""
    version = opts.tag[1:] if opts.tag else opts.version
    require(version, f"{opts.action} needs --tag or --version, the release that was staged")
    records = [read(path)["new"] for path in (home / "releases").glob(f"{version}-*/deployment.json")]
    records = [record for record in records if record["port"] == opts.port and record["commit"].startswith(opts.commit or "")]
    require(len(records) == 1, f"{len(records)} releases {version} are staged for port {opts.port}, expected one" + ("; name it with --commit" if records else ""))
    return {"version": version, "commit": records[0]["commit"], "sha256": records[0]["release"]}


def resolve(opts, temp: Path, home: Path, *, fetch=staged_release.download) -> None:
    """Puts version, commit and checksum into opts. What was given by hand has to agree with where they come from."""
    require(not opts.tag or verify_release.TAG.fullmatch(opts.tag), "--tag is the tag of a release, vX.Y.Z")
    if opts.action == "plan":  # is only about the port
        opts.version, opts.commit, opts.sha256 = opts.version or "0.0.0", opts.commit or "0" * 40, opts.sha256 or "0" * 64
        return
    found = to_stage(opts, temp, fetch) if opts.action == "stage" else was_staged(opts, home)
    for name in IDENTITY:
        given = getattr(opts, name)
        require(not given or given == found[name] or name == "commit" and found[name].startswith(given), f"--{name} {given} is not what the release says: {found[name]}")
        setattr(opts, name, found[name])
    require(re.fullmatch(r"\d+\.\d+\.\d+", opts.version) and re.fullmatch("[a-f0-9]{40}", opts.commit)
            and re.fullmatch("[a-f0-9]{64}", opts.sha256), "Invalid release identity")


def act(opts) -> None:
    release = Release(opts)
    with deploy_lock(release.home):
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
