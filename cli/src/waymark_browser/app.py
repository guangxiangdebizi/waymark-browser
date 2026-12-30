"""Install, start and stop the Waymark desktop app (an Electron + Node project)."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from . import __version__, endpoints, instances, mac_app, registrations, stopping
from .app_log import open_log
from .app_source import SOURCE_MARKER, app_version, check_ref, download, read_archive, release_source, safe_extract
from .client import Client, WaymarkError
from .doctor_fingerprint import doctor_engines_row, print_doctor_rows, version_sync_rows
from .doctor_settings import secret_store_rows, settings_rows, sign_in_rows
from .instance_files import beside
from .stopping import stop_app
from .verify_release import REPO, TAG, VerificationError, refuse_downgrade
from .win_shim import doctor_shim_row, ensure_waymark_command

IS_WINDOWS = os.name == "nt"
INSTALL_IDLE_LIMIT = 60
NPM_MIRROR = "https://registry.npmmirror.com"
PYPI_MIRROR = "https://pypi.tuna.tsinghua.edu.cn/simple"
ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
APP_ARCHIVE = Path(__file__).with_name("app-source.tar.gz")


def home() -> Path:
    return Path(os.environ.get("WAYMARK_HOME") or Path.home() / ".waymark")


def state_file() -> Path:
    return home() / "app.json"


def log_file() -> Path:
    return home() / "logs" / "app.log"


def install_file() -> Path:
    """Where `waymark setup` remembers the app directory it installed to."""
    return home() / "install.json"


def permission_hint(directory: Path) -> str:
    if IS_WINDOWS:
        return (f'If Waymark was installed from an administrator terminal, run: icacls "{directory}" /reset /T '
                "(or install it again from a normal terminal).")
    return f'Check the owner of "{directory}"; if it was installed with sudo, install it again as your own user.'


class NoDisplay(SystemExit):
    """Linux without a screen to show windows on."""


class AppDirUnreadable(SystemExit):
    """An app directory exists but this user may not read it, e.g. it was installed from an elevated terminal."""


def is_app_dir(path: Path) -> bool:
    package = path / "package.json"
    try:
        return json.loads(package.read_text(encoding="utf-8-sig")).get("name") == "waymark-browser"
    except PermissionError:
        raise AppDirUnreadable(f"No permission to read {package}. {permission_hint(path)}") from None
    except (OSError, ValueError):
        return False


def install_record() -> dict:
    try:
        record = json.loads(install_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def remembered_app_dir() -> str | None:
    value = install_record().get("app_dir")
    return value if isinstance(value, str) and value else None


def remember_app_dir(directory: Path) -> None:
    try:
        install_file().parent.mkdir(parents=True, exist_ok=True)
        install_file().write_text(json.dumps({"app_dir": str(directory)}, indent=2) + "\n", encoding="utf-8")
    except OSError as error:
        print(f"Note: could not record the app directory in {install_file()} ({error.strerror or error}); "
              f"pass --app-dir {directory} or set WAYMARK_APP_DIR.", flush=True)


def find_app_dir(explicit: str | None = None) -> Path | None:
    # The last candidate is the directory the latest `waymark setup` installed to, so `setup --dir DIR` needs no
    # --app-dir afterwards. Everything before it keeps its earlier priority.
    candidates = [explicit, os.environ.get("WAYMARK_APP_DIR"), str(home() / "app"), os.getcwd(), remembered_app_dir()]
    for candidate in candidates:
        if candidate and is_app_dir(Path(candidate).expanduser()):
            return Path(candidate).expanduser().resolve()
    return None


def tool(name: str) -> str | None:
    return shutil.which(name + ".cmd") if IS_WINDOWS and shutil.which(name + ".cmd") else shutil.which(name)


def node_version() -> tuple[int, ...] | None:
    node = tool("node")
    if not node:
        return None
    try:
        out = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=20).stdout.strip().lstrip("v")
        return tuple(int(part) for part in out.split(".")[:3])
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def remember_python(python_path: str) -> None:
    try:
        target = home() / "python-path"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(python_path.strip() + "\n", encoding="utf-8")
    except OSError:
        pass


def remember_command() -> None:
    """Where this command line is, for the apps that Waymark is connected to: one opened from the Dock of macOS does not know
    the folders of a shell (#487). A link to it is preferred, since that stays where it is when the package is installed anew."""
    if IS_WINDOWS:
        return
    called = Path(sys.argv[0])
    own = called if called.name == "waymark" and called.is_file() else Path(sys.executable).with_name("waymark")
    try:
        if not own.is_file():
            return
        links = [Path(found) for found in (shutil.which("waymark"), Path.home() / ".local/bin/waymark") if found]
        command = next((link for link in links if link.is_file() and link.resolve() == own.resolve()), own)
        target = home() / "command-path"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(os.path.abspath(command) + "\n", encoding="utf-8")
    except OSError:
        pass


def has_ddddocr(python: str = sys.executable) -> bool:
    try:
        return subprocess.run([python, "-c", "import ddddocr"], capture_output=True, timeout=60).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def ensure_ddddocr() -> bool:
    """ddddocr is a dependency of this package; install it into this Python when it is still missing
    (pip --no-deps, an old [ocr]-less install), retrying through a mirror when PyPI is unreachable."""
    if has_ddddocr():
        remember_python(sys.executable)
        return True
    base = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "ddddocr>=1.5"]
    for extra in ([], ["-i", PYPI_MIRROR]):
        print("$ " + " ".join(base + extra), flush=True)
        try:
            if subprocess.run(base + extra).returncode == 0 and has_ddddocr():
                remember_python(sys.executable)
                return True
        except OSError:
            break
    print(f"Could not install ddddocr into {sys.executable}; CAPTCHAs go to the agent or to you until it is installed.", flush=True)
    return False


def run(command: list[str], cwd: Path, env: dict | None = None) -> None:
    print("$ " + " ".join(command), flush=True)
    result = subprocess.run(command, cwd=cwd, env=env)
    if result.returncode:
        raise SystemExit(f"Command failed with exit code {result.returncode}: {' '.join(command)}")


# ---------------------------------------------------------------- setup
def setup_source(ref: str | None, archive_path: str | None, allow_unverified: bool = False) -> tuple[bytes, dict]:
    if archive_path:
        print(f"Using local source archive {archive_path} ...", flush=True)
        return read_archive(archive_path)
    if not ref:
        try:
            archive = APP_ARCHIVE.read_bytes()
        except FileNotFoundError:
            print("No bundled app source; using the published release.", flush=True)
        except OSError as error:
            raise SystemExit(f"Cannot read bundled app source: {error}") from error
        else:
            print(f"Using bundled Waymark app source (wheel v{__version__}) ...", flush=True)
            return archive, {"bundled": True, "version": __version__}
    requested = ref or f"v{__version__}"
    if allow_unverified:
        print(f"Downloading {REPO}@{requested} WITHOUT verification (--allow-unverified) ...", flush=True)
        return download(requested), {"repo": REPO, "ref": requested, "verified": False}
    print(f"Downloading release {REPO}@{requested} and checking it against its published checksums ...", flush=True)
    return release_source(requested)


def _replace_files(source: Path, target: Path, keep: set[str]) -> None:
    for item in target.iterdir():
        if item.name not in keep:
            shutil.rmtree(item) if item.is_dir() and not item.is_symlink() else item.unlink()
    for item in source.iterdir():
        if item.name not in keep:
            shutil.move(str(item), str(target / item.name))


def refuse_running(target: Path) -> None:
    """Setup replaces the files a running Waymark loads from. On Windows it then stopped in the middle, at the Electron that was
    in use, and neither the old nor the new one started again. Closing its window leaves Waymark running, so this is easily missed."""
    port = next((port for port, info in instances.answering(instances.recorded(home())).items() if stopping.same_folder(info.get("appDir"), str(target))), None)
    for file in target.glob("data/*/waymark-userdata.lock"):  # src/core/userDataLock.ts: also one that nobody noted, or that still starts
        if port:
            break
        with contextlib.suppress(OSError, ValueError, KeyError, TypeError, AttributeError):
            lock = json.loads(file.read_text(encoding="utf-8"))
            noted = datetime.fromisoformat(lock["startedAt"].replace("Z", "+00:00")).timestamp()
            if stopping.alive(lock["pid"]) and not stopping.another_program(lock["pid"], {"started": noted}):
                port = lock["port"]
    if port:
        raise SystemExit(f"Waymark is running from {target}, at port {port}, so nothing was changed. Close it first: waymark stop --port {port}")


def setup(app_dir: str | None, ref: str | None, skip_install: bool = False, archive_path: str | None = None,
          allow_unverified: bool = False, allow_downgrade: bool = False, applications: str | None = None, port: int | None = None) -> Path:
    target = (Path(app_dir).expanduser() if app_dir else home() / "app").resolve()
    if (applications or port) and not mac_app.on_mac():
        raise SystemExit("setup: --applications and --port are for macOS")
    before = mac_app.read_record(home()) if mac_app.on_mac() else {}
    if before.get("app_dir") == str(target):  # the icon that an earlier setup of this installation put there moves along with it
        applications, port = applications or before.get("applications"), port or before.get("port")
    folder = Path(applications).expanduser().resolve() if applications else None
    if folder:
        mac_app.check_place(folder)
    if archive_path and ref:
        raise SystemExit("setup: use either --ref (download from GitHub) or --archive (a local source .tar.gz), not both")
    check_ref(ref, allow_unverified)
    if target.exists() and (not target.is_dir() or
                            (any(target.iterdir()) and not is_app_dir(target)) or
                            (target / ".git").exists()):
        raise SystemExit(f"Refusing to replace {target}: choose an empty directory or a Waymark installation without .git.")
    refuse_running(target)
    installed = app_version(target)
    if ref and TAG.fullmatch(ref):
        refuse_downgrade(installed, ref[1:], allow_downgrade)  # before downloading anything
    archive, source = setup_source(ref, archive_path, allow_unverified)
    source["sha256"] = hashlib.sha256(archive).hexdigest()
    with beside(Path(tempfile.gettempdir()), "waymark-setup-") as temp:
        staging = temp / "src"
        staging.mkdir()
        safe_extract(archive, staging)
        if not is_app_dir(staging):
            raise SystemExit("Source archive is not a Waymark app checkout")
        found = app_version(staging)
        if source.get("commit") and found != source["version"]:
            raise VerificationError(f"The archive of {source['ref']} holds Waymark {found}; it was not installed")
        refuse_downgrade(installed, found, allow_downgrade)
        target.mkdir(parents=True, exist_ok=True)
        keep = {"data", "node_modules", ".venv"}
        # config/local.json belongs to the user. Leave it in place while updating the shipped defaults.
        config = target / "config"
        if config.is_dir() and not config.is_symlink() and (config / "local.json").exists():
            (staging / "config").mkdir(exist_ok=True)
            _replace_files(staging / "config", config, {"local.json"})
            keep.add("config")
        _replace_files(staging, target, keep)
    # Where this install came from, so a test run can confirm it runs the source it meant to.
    (target / SOURCE_MARKER).write_text(json.dumps(source, indent=2) + "\n", encoding="utf-8")
    print(f"App source installed to {target}", flush=True)
    if skip_install:
        remember_app_dir(target)
        return target
    build(target, port)
    if folder:
        mac_app.place(target, folder, home(), port)
    remember_app_dir(target)
    ensure_ddddocr()
    ensure_waymark_command()
    print("Done. Start the browser with: waymark start", flush=True)
    return target


def stop_install(process: subprocess.Popen) -> None:
    # A stalled npm.cmd on Windows also owns a node.exe child holding node_modules open.
    if IS_WINDOWS:
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)
        if process.poll() is None:
            process.kill()
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):  # macOS: all of the group has ended and only waits to be collected
            pass
    process.wait()


def temp_bytes(directory: Path) -> int:
    size = 0
    for root, _, files in os.walk(directory):
        for name in files:
            try:
                size += (Path(root) / name).stat().st_size
            except FileNotFoundError:
                pass
    return size


def run_install(command: list[str], cwd: Path, env: dict, *, download_dir: Path | None = None,
                progress_line: Callable[[str], bool] = bool) -> None:
    print("$ " + " ".join(command), flush=True)
    updates: queue.Queue = queue.Queue()
    with subprocess.Popen(command, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          encoding="utf-8", errors="replace", start_new_session=not IS_WINDOWS) as process:
        def read_output() -> None:
            try:
                for line in process.stdout:
                    updates.put(line)
            finally:
                updates.put(None)

        threading.Thread(target=read_output, daemon=True).start()
        last_progress = time.monotonic()
        size = 0
        output_closed = False
        try:
            while not output_closed or process.poll() is None:
                if output_closed:
                    time.sleep(0.2)
                else:
                    try:
                        line = updates.get(timeout=0.2)
                    except queue.Empty:
                        pass
                    else:
                        if line is None:
                            output_closed = True
                        else:
                            print(line, end="", flush=True)
                            if progress_line(line.strip()):
                                last_progress = time.monotonic()
                if download_dir is not None:
                    # Electron only renders its progress bar in a terminal. Watch actual download bytes instead.
                    current_size = temp_bytes(download_dir)
                    if current_size != size:
                        size, last_progress = current_size, time.monotonic()
                if time.monotonic() - last_progress >= INSTALL_IDLE_LIMIT:
                    raise SystemExit(f"No progress for {INSTALL_IDLE_LIMIT} s: {' '.join(command)}")
        finally:
            if process.poll() is None:
                stop_install(process)
        if process.returncode:
            raise SystemExit(f"Command failed with exit code {process.returncode}: {' '.join(command)}")


def npm_progress(line: str) -> bool:
    # Failed fetch attempts can keep producing logs while no packages are being installed.
    return line.startswith(("npm http cache ", "npm info run ")) or bool(
        re.match(r"npm http fetch (?:GET|HEAD) [23]\d\d ", line))


def install_packages(app_dir: Path, port: int | None = None) -> dict:
    """What the lock file of the release in `app_dir` names, checked against its hashes, and Electron. Returns the environment to build it in."""
    version = node_version()
    if not version:
        raise SystemExit("Node.js 22.13+ is required: https://nodejs.org/")
    if version < (22, 13):
        print(f"Warning: Node.js {'.'.join(map(str, version))} found; it lacks the database that schedules, access tokens and accounts need. Install 22.13 or newer.", flush=True)
    npm = tool("npm")
    if not npm:
        raise SystemExit("npm was not found next to Node.js")
    env = dict(os.environ)
    env.pop("NODE_ENV", None)
    # Older Electron versions download in npm postinstall. Keep the two retries independent there too.
    npm_env = {**env, "ELECTRON_SKIP_BINARY_DOWNLOAD": "1"}
    ci = [npm, "ci", "--include=dev", "--no-audit", "--no-fund", "--loglevel=http"]
    try:
        run_install([*ci, "--fetch-retries=0"], app_dir, npm_env, progress_line=npm_progress)
    except SystemExit as error:
        print(f"npm install failed ({error}). Retrying with {NPM_MIRROR} ...", flush=True)
        # npm rewrites the default registry host in package-lock.json, keeping the locked integrity hashes.
        run_install([*ci, f"--registry={NPM_MIRROR}", "--replace-registry-host=npmjs", "--fetch-retries=2",
                     "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=5000"], app_dir, npm_env,
                    progress_line=npm_progress)
    ensure_electron(app_dir, env)
    if mac_app.on_mac():
        mac_app.name_electron(app_dir, app_version(app_dir) or __version__, port)
    return env


def build(app_dir: Path, port: int | None = None) -> None:
    env = install_packages(app_dir, port)
    run([tool("npm"), "run", "build"], app_dir, env)


def ensure_electron(directory: Path, env: dict) -> None:
    if electron_binary(directory):
        return
    package = directory / "node_modules" / "electron"
    node = tool("node")
    hint = (f"Electron executable missing under {package / 'dist'}. "
            f'From "{package}", run: node install.js. If the download is blocked, '
            "set ELECTRON_MIRROR to a trusted mirror and retry python -m waymark_browser setup.")
    if not node or not (package / "install.js").is_file():
        raise SystemExit(f"Cannot run the local Electron installer. {hint}")
    def install(settings: dict) -> None:
        with tempfile.TemporaryDirectory() as temp:
            run_install([node, "install.js"], package, {**settings, "TMPDIR": temp, "TMP": temp, "TEMP": temp},
                        download_dir=Path(temp))
        if not electron_binary(directory):
            raise SystemExit("Electron installer did not produce an executable.")

    try:
        try:
            install(env)
        except SystemExit as error:
            print(f"Electron install failed ({error}). Retrying with {ELECTRON_MIRROR} ...", flush=True)
            mirror_env = {k: v for k, v in env.items() if k.lower() not in {
                "npm_config_electron_mirror", "npm_package_config_electron_mirror"}}
            install({**mirror_env, "ELECTRON_MIRROR": ELECTRON_MIRROR})
    except (OSError, SystemExit) as error:
        raise SystemExit(f"{error}\n{hint}") from error


# ---------------------------------------------------------------- start / stop
def read_state() -> dict:
    try:
        return json.loads(state_file().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def electron_binary(directory: Path) -> Path | None:
    package = directory / "node_modules" / "electron"
    try:
        name = (package / "path.txt").read_text(encoding="utf-8").strip()
    except (OSError, UnicodeError):
        return None
    relative = Path(name)
    if not name or relative.anchor or ".." in relative.parts:
        return None
    binary = package / "dist" / relative
    if not binary.is_file() or not os.access(binary, os.X_OK):
        return None
    # macOS takes the name of a program from the path it was started with, also when that leads through a link (mac_app.py).
    return binary.resolve() if mac_app.on_mac() else binary


def launch_command(directory: Path, node: str, env: dict) -> list:
    """Apps from 0.6 run their runtime inside Electron's main process: start Electron directly, one process tree
    and no extra Node process. Older builds (or WAYMARK_LEGACY_DRIVER=1) use the Node launcher."""
    env.pop("ELECTRON_RUN_AS_NODE", None)
    binary = electron_binary(directory)
    if binary and (directory / "dist" / "app" / "inprocess.js").exists() and env.get("WAYMARK_LEGACY_DRIVER") != "1":
        env["WAYMARK_INPROCESS"] = "1"
        extra = env.get("WAYMARK_ELECTRON_ARGS", "").split()
        return [str(binary), *extra, str(Path("dist") / "app" / "electron-main.js"), "--waymark-inprocess"]
    return [node, str(Path("dist") / "app" / "launcher.js")]


def prepare(directory: Path, port: int | None) -> tuple[list, dict]:
    """The command that starts the app, and the environment it needs."""
    if not (directory / "dist" / "app" / "launcher.js").exists():
        build(directory)
    if gone := mac_app.missing(directory):
        raise SystemExit(gone)
    node = tool("node")
    if not node:
        raise SystemExit("Node.js 22.13+ is required: https://nodejs.org/")
    remember_command()
    env = dict(os.environ)
    if port:
        env["WAYMARK_PORT"] = str(port)
    if "WAYMARK_PYTHON" not in env:
        rel_py = ("Scripts", "python.exe") if IS_WINDOWS else ("bin", "python")
        for candidate in (
            sys.executable,
            str(home() / "venv" / Path(*rel_py)),
        ):
            if Path(candidate).is_file() and has_ddddocr(candidate):
                env["WAYMARK_PYTHON"] = candidate
                remember_python(candidate)
                break
    if sys.platform.startswith("linux"):
        if not (env.get("DISPLAY") or env.get("WAYLAND_DISPLAY")):
            raise NoDisplay("No display found. Waymark is a desktop app; on a headless server run: xvfb-run -a waymark start --foreground")
        if hasattr(os, "geteuid") and os.geteuid() == 0 and "--no-sandbox" not in env.get("WAYMARK_ELECTRON_ARGS", ""):
            env["WAYMARK_ELECTRON_ARGS"] = (env.get("WAYMARK_ELECTRON_ARGS", "") + " --no-sandbox").strip()
    return launch_command(directory, node, env), env


def show_window(client: Client) -> bool:
    """Brings the window of a Waymark that runs to the front (#338). False: there is none, or that release cannot be asked."""
    client.headers["X-Waymark-Local-Settings"] = "1"
    try:
        return bool((client.api("window/show", {}) or {}).get("window"))
    except (WaymarkError, ValueError):
        return False


# Set for whoever asks and not for an instance in its own folder: what belongs to that one is in its script (src/core/instances.ts).
FOREIGN = re.compile(r"WAYMARK_(?!HOME$)|AGENT_BROWSER_|ELECTRON_|NODE_OPTIONS$|PYTHONPATH$", re.IGNORECASE)


def start(app_dir: str | None, port: int | None, foreground: bool, timeout: float, url: str | None, *, attended: bool = True) -> int:
    """`attended`: a person asked for it and gets the window. Without one Waymark runs with none until somebody asks (#338)."""
    from . import service  # which starts by this module what has no script of its own
    client = Client(url or (f"http://127.0.0.1:{port}" if port else None), timeout=10)
    asked, terminal = port or (urlsplit(url).port if url else None), attended and sys.stdout.isatty()
    script = service.launch_script(asked) if asked and not app_dir else None
    if script and not script.is_file():
        script = None
    directory = find_app_dir(app_dir)
    if not directory and not script:
        raise SystemExit("Waymark app not found. Install it with `waymark setup`, or pass --app-dir / set WAYMARK_APP_DIR.")
    if client.health():
        # A person who starts it again looks for its window. An agent or a script only wants to know that it runs.
        shown = terminal and show_window(client)
        print("\n".join([f"Waymark is already running at {client.url}" + (". Its window is in front now." if shown else ""), *endpoints.notice(client.url)]))
        return 0
    if (foreground or not script) and instances.await_update(home(), urlsplit(client.url).port or instances.DEFAULT_PORT, timeout):
        print(f"Waymark is running. MCP endpoint: {client.url}/mcp")
        return 0
    if script:
        # The default app on this port would be another Waymark: an empty one, in the way of the one that was meant (#360).
        env = {key: value for key, value in os.environ.items() if not FOREIGN.match(key)} | ({"WAYMARK_START_WINDOW": "front"} if terminal else {})
        if foreground:
            return subprocess.call(service.command_of(script), cwd=script.parent, env=env)
        service.start_one({"port": asked}, env=env, seconds=timeout)
        print("\n".join([f"Waymark is running. MCP endpoint: {client.url}/mcp", *endpoints.notice(client.url)]))
        return 0
    command, env = prepare(directory, port)
    if not attended:
        env["WAYMARK_ROLLOUT_BACKGROUND"] = "1"
    if foreground:
        return subprocess.call(command, cwd=directory, env=env)
    log = log_of(env)
    kwargs: dict = {"cwd": directory, "env": env, "stdout": log, "stderr": subprocess.STDOUT, "stdin": subprocess.DEVNULL}
    if IS_WINDOWS:
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | 0x00000008  # DETACHED_PROCESS
    else:
        kwargs["start_new_session"] = True
    process = subprocess.Popen(command, **kwargs)
    note_process(process.pid, directory, client.url)
    deadline = time.time() + timeout
    while time.time() < deadline:
        if process.poll() is not None:
            raise SystemExit(f"Waymark exited during startup (code {process.returncode}). Log: {log_file()}")
        if client.health():
            print("\n".join([f"Waymark is running. MCP endpoint: {client.url}/mcp", *endpoints.notice(client.url)]))
            return 0
        time.sleep(1)
    raise SystemExit(f"Waymark did not become ready within {timeout:.0f}s. Log: {log_file()}")


def log_of(env: dict):
    """The log the app writes to, opened, and named in `env` when the app may empty it itself."""
    log, appends = open_log(log_file())
    env.pop("WAYMARK_LOG_FILE", None)
    if appends:
        env["WAYMARK_LOG_FILE"] = str(log_file().resolve())
    return log


def note_process(pid: int, directory: Path, url: str) -> None:
    state_file().parent.mkdir(parents=True, exist_ok=True)
    state_file().write_text(json.dumps({"pid": pid, "app_dir": str(directory), "url": url, "started": time.time()}), encoding="utf-8")


def plan_for(pid: int, program: Path, port: int | None, timeout: float) -> dict:
    """What the process `pid`, which runs `program`, has to be started with to be Waymark. {} when it is not needed (mac_app.become)."""
    from . import service
    client = Client(f"http://127.0.0.1:{port}" if port else None, timeout=10)
    at = urlsplit(client.url).port or instances.DEFAULT_PORT
    if client.health() or instances.await_update(home(), at, timeout):
        show_window(client)
        return {}
    directory = find_app_dir()
    if directory and not service.launch_script(at).is_file():
        command, env = prepare(directory, port)
        if stopping.same_folder(command[0], str(program)):
            log_of(env).close()
            note_process(pid, directory, client.url)
            return {"args": command[1:], "cwd": str(directory), "log": str(log_file()), "env": {**env, "WAYMARK_START_WINDOW": "front", "WAYMARK_OPENED_BY_HAND": "1"}}
    # An instance with a start script of its own, or a bundle from before the last setup: that one starts, and this process ends.
    start(None, port, False, timeout, None)
    show_window(client)
    return {}


def stop() -> int:
    outcome = stop_app(read_state())
    state_file().unlink(missing_ok=True)
    print({"none": "No Waymark process started by this CLI is running.", "closed": "Waymark stopped.",
           "ended": "Waymark did not close in time and was ended by force. Its last few seconds of changes may be missing."}[outcome])
    return 0


def _norm_app_path(value: str) -> str:
    if len(value) >= 2 and value[1] == ":" and ("\\" in value or IS_WINDOWS):
        return value.replace("/", "\\").rstrip("\\").lower()
    try:
        return str(Path(value).expanduser().resolve()).rstrip("/")
    except OSError:
        return value.rstrip("/")


def graphics_rows(client: Client) -> list:
    try:
        problem = (client.api("health?graphics=1") or {}).get("graphics")
    except (WaymarkError, ValueError, AttributeError, OSError):
        return []
    if not isinstance(problem, dict) or problem.get("count", 0) < 2:
        return []
    card = " ".join(str(problem.get(key) or "") for key in ("card", "driver", "date")).strip()
    return [("Graphics", f"{problem['count']} unexpected exits in 7 days. {card or 'Driver unknown'}. Try updating the driver or improving cooling.", False)]


def doctor(app_dir: str | None, url: str | None, mcp_endpoint: str | None = None, as_json: bool = False) -> int:
    version = node_version()
    unreadable = None
    try:
        directory = find_app_dir(app_dir)
    except AppDirUnreadable as error:
        directory, unreadable = None, str(error)
    client = Client(url, timeout=5)
    info = client.probe_health()
    running_text = "no"
    if info:
        parts = [f"v{info['version']}" if info.get("version") else "", f"pid {info['pid']}" if info.get("pid") else "", str(info["appDir"]) if info.get("appDir") else ""]
        suffix = f" ({', '.join(p for p in parts if p)})" if any(parts) else ""
        running_text = f"yes at {client.url}{suffix}"
    rows = [
        ("Python", f"{sys.version.split()[0]} ({sys.executable})", True),
        ("Node.js", ".".join(map(str, version)) if version else "missing - install Node.js 22.13+", bool(version) and version >= (22, 13)),
        ("npm", tool("npm") or "missing", bool(tool("npm"))),
        ("App directory", str(directory) if directory else unreadable or "not installed - run `waymark setup`", bool(directory)),
        ("App built", "yes" if directory and (directory / "dist" / "app" / "launcher.js").exists() else "no", bool(directory and (directory / "dist" / "app" / "launcher.js").exists())),
        ("ddddocr", "installed" if has_ddddocr() else "missing - run `waymark setup` or pip install -U waymark-browser", has_ddddocr()),
        ("Running", running_text, True),
        doctor_engines_row(directory, info),
    ]
    rows.extend(version_sync_rows(info, directory, __version__, client.url, _norm_app_path, install_record()))
    if info:
        rows.extend(graphics_rows(client))
    steps: list[str] = []
    if mcp_endpoint:  # issue #49: a read-only check that an independently registered MCP client reaches the same process
        endpoint, steps = endpoints.endpoint_rows(client.url, info, mcp_endpoint)
        rows.extend(endpoint)
    elif not os.getenv("WAYMARK_HOME"):  # #49: the same check by itself for local clients registered over HTTP; a custom home is not this user's setup
        endpoint, steps = endpoints.registration_rows(client.url, info, registrations.find(), home())
        rows.extend(endpoint)
    settings, notes = settings_rows(info)
    rows.extend([*settings, *sign_in_rows(info), *secret_store_rows(info)])
    steps.extend(notes)
    rows.extend(doctor_shim_row())
    from . import service
    if left_down := service.problem():
        rows.append(("Start after sign-in", left_down, False))
    from . import auto_update
    if late := auto_update.left_behind(home()):
        rows.append(("Automatic updates", late, False))
    from . import tidy
    rows.append(tidy.doctor_row(home(), client, bool(info)))
    if sys.platform.startswith("linux"):
        display = os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")
        rows.append(("Display", display or "none - use xvfb-run on servers", bool(display)))
    return print_doctor_rows(rows, steps, as_json)
