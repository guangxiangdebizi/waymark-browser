"""What starts a Waymark that is not running goes along with an upgrade in place (#314).

`waymark start`, `waymark run` and the jobs of the system's own scheduler start the release that ~/.waymark/install.json
names, with the command line of this Python. An upgrade in place wrote only instances/<port>/, so both stayed at the
release before, and the next Waymark somebody started was that one, with its own data folder.

    python scripts/start_record.py PORT    both go to the release that runs there, after an upgrade that left them behind
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import site
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rollout_windows as rollout  # noqa: E402
import staged_release  # noqa: E402


def recorded(home: Path, port: int) -> dict | None:
    """The start record, if it is about the instance on this port."""
    try:
        record = rollout.read(home / "install.json")
    except (OSError, ValueError):
        return None
    return record if isinstance(record, dict) and record.get("port") == port else None


def version_in(folder: str | None) -> str | None:
    try:
        return rollout.read(Path(folder or "") / "package.json")["version"]
    except (OSError, ValueError, KeyError):
        return None


def follow(home: Path, port: int, app: Path, version: str, *, python_exe: str = sys.executable, runner=rollout.run) -> dict:
    """Brings the record and the command line to `app`. An instance that runs already is not undone for either: what stayed behind is said."""
    record = recorded(home, port)
    if record is None:
        return {}
    before = version_in(record.get("app_dir"))
    try:
        staged = rollout.read(app / "deployment.json")["new"]
    except (OSError, ValueError, KeyError):
        staged = {}
        if (app / staged_release.KEPT / staged_release.FILES).is_file():
            try:
                identity = staged_release.identity(app / staged_release.KEPT)
                if identity["version"] == version:
                    staged = {"release": identity["sha256"], "commit": identity["commit"]}
            except staged_release.Refused:
                pass
    kept = {key: value for key, value in record.items() if key not in ("app_dir", "release", "commit")}
    named = {key: staged[key] for key in ("release", "commit") if key in staged}
    backups = home / "instances" / str(port) / "backups"
    try:
        backups.mkdir(parents=True, exist_ok=True)
        rollout.write(backups / f"install-{before or 'unknown'}.json", record)
        rollout.write(home / "install.json", {**kept, **named, "app_dir": str(app)})
        starts = {"from": before, "to": version}
    except OSError as error:
        starts = {"stays": before, "left": f'{home / "install.json"} could not be written ({type(error).__name__}: {error}). Once it can: "{python_exe}" "{Path(__file__).resolve()}" {port}'}
    line = command_line(home, app, version, python_exe=python_exe, runner=runner)
    return {"starts": starts, "commandLine": line, **({} if "left" in line else skills(home, python_exe=python_exe, runner=runner))}


def skills(home: Path, *, python_exe: str, runner) -> dict:
    """The skill that coding agents were given is a copy, so it is of the release it was copied from (#383)."""
    try:
        renewed = [item["label"] for item in json.loads(runner([python_exe, "-m", "waymark_browser", "install-skills", "--renew", "--json"], home))["clients"]]
        return {"skills": renewed} if renewed else {}
    except (OSError, subprocess.SubprocessError, RuntimeError, ValueError, KeyError, TypeError, SystemExit) as error:
        return {"skills": f'not renewed ({type(error).__name__}: {str(error)[:200]}). By hand: waymark install-skills'}


def command_line(home: Path, app: Path, version: str, *, python_exe: str, runner) -> dict:
    """The CLI of this Python gets the release's own wheel. A newer one stays: it talks to older instances, not the other way round."""
    wheel = rollout.find_bundled_wheel(app, version)
    try:
        pointer = rollout.installed_cli(home, python_exe=python_exe, runner=runner)
        if pointer is None:
            return {"left": f"{python_exe} has no waymark-browser"}
        before = runner([python_exe, "-m", "waymark_browser", "--version"], home).split()[-1]
        if rollout.verify_release.version_key(before) >= rollout.verify_release.version_key(version):
            return {"stays": before}
        if wheel is None:
            return {"left": f"{before}: this release folder has no wheel of the command line"}
        rollout.install_bundled_wheel(wheel, home, python_exe=python_exe, user_site=pointer.is_relative_to(site.getusersitepackages()), runner=runner)
        after = runner([python_exe, "-m", "waymark_browser", "--version"], home).split()[-1]
        return {"from": before, "to": after} if after == version else {"left": f"{after}: another waymark-browser comes first in {python_exe}"}
    except (OSError, subprocess.SubprocessError, RuntimeError, IndexError, SystemExit) as error:
        # A command line for all users of the computer needs an administrator, for example.
        return {"left": f'it could not be replaced ({type(error).__name__}: {str(error)[:200]}). By hand: "{python_exe}" -m pip install --no-deps "{wheel}"'}


def main(arguments: list[str] | None = None, *, home: Path | None = None, get=rollout.get) -> None:
    parser = argparse.ArgumentParser(description="Bring `waymark start` and this Python's command line to the release that runs on a port.")
    parser.add_argument("port", type=int)
    port = parser.parse_args(arguments).port
    home = home or Path.home() / ".waymark"
    running = get(port, "/health")
    result = follow(home, port, Path(running["appDir"]), running["version"])
    rollout.require(result, f"{home / 'install.json'} is not about port {port}, so nothing was changed")
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
