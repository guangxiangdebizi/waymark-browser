"""End the app that `waymark start` started: ask it to close, wait, and only then end it by force (#119).

A forced end leaves Chrome's cookies and Waymark's databases as they were at that instant, and the lock of the data
folder behind. Asked over its own API, the app closes the way closing its window does.
"""
from __future__ import annotations

import os
import re
import signal
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

from . import windows_process
from .client import Client, WaymarkError

IS_WINDOWS = os.name == "nt"
QUIT_SECONDS = 20.0  # after the app said it is closing: every browser it runs has to end first
ASK_SECONDS = 5.0  # after a close request nobody confirmed
START_TOLERANCE = 2.0
LOCAL = {"X-Waymark-Local-Settings": "1"}


def alive(pid: int | None) -> bool:
    if not pid:
        return False
    if IS_WINDOWS:
        # In the code page of consoles, which is not the one Python decodes with; the number is plain in every one.
        out = subprocess.run(["tasklist", "/FI", f"PID eq {pid}", "/NH"], capture_output=True, text=True, errors="replace").stdout
        return str(pid) in (out or "")
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def started_at(pid: int, *, runner=subprocess.run) -> float | None:
    """When the process with this number started (seconds since 1970), or None when the system does not say."""
    try:
        if IS_WINDOWS:
            text = windows_process.describe(pid, runner=runner).get("started") or ""
            # Seven digits of a second; Python before 3.11 reads six at most.
            return datetime.fromisoformat(re.sub(r"(\.\d{1,6})\d*", r"\1", text).replace("Z", "+00:00")).timestamp()
        done = runner(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True, timeout=10,
                      env={**os.environ, "LC_ALL": "C", "TZ": "UTC0"})
        return datetime.strptime(" ".join(done.stdout.split()), "%a %b %d %H:%M:%S %Y").replace(tzinfo=timezone.utc).timestamp()
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def another_program(pid: int, state: dict) -> bool:
    """Whether the number was given to another program after the app had ended without `waymark stop`."""
    noted, began = state.get("started"), started_at(pid)
    return bool(noted and began and began > noted + START_TOLERANCE)


def same_folder(one: str | None, two: str | None) -> bool:
    try:
        return bool(one and two) and Path(one).resolve() == Path(two).resolve()
    except OSError:
        return False


def ask_to_quit(url: str) -> bool:
    """`POST /api/restart/quit`, there since 0.29. False when nobody answers, or an older release does not know it."""
    try:
        return bool((Client(url, timeout=10, headers=LOCAL).api("restart/quit", {"force": True}) or {}).get("ok"))
    except (WaymarkError, ValueError):
        return False


def in_progress(blockers: list) -> str:
    return ", ".join(f"{item.get('count', '?')} {str(item.get('kind', 'work')).replace('_', ' ')}" + (f" ({', '.join(item['urls'])})" if item.get("urls") else "") for item in blockers)


def stop_port(port: int, force: bool = False, seconds: float = QUIT_SECONDS) -> str:
    """Close the Waymark on a port the way closing its window does. It says no while work is in progress there."""
    url = f"http://127.0.0.1:{port}"
    client = Client(url, timeout=30, headers=LOCAL)
    info = client.probe_health()
    if not info:
        return f"No Waymark runs on port {port}."
    try:
        client.api("restart/quit", {"force": force})
    except WaymarkError as error:
        busy = (error.data or {}).get("blockers")
        if not busy:
            raise
        raise WaymarkError(f"Waymark on port {port} was not closed. In progress there: {in_progress(busy)}. "
                           f"Try again later, or end it all the same: waymark stop --port {port} --force", code=error.code, data=error.data) from None
    pid = info.get("pid")
    if pid and not gone_within(pid, seconds):
        raise WaymarkError(f"Waymark on port {port} is closing and has not ended after {seconds:g} s (process {pid}).", code="TIMEOUT")
    return f"Waymark on port {port} is closed."


def gone_within(pid: int, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while alive(pid):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.25)
    return True


def request_close(pid: int) -> bool:
    """The system's own way to ask a program to close: WM_CLOSE on Windows, SIGTERM elsewhere. False: it cannot be asked."""
    if IS_WINDOWS:
        return subprocess.run(["taskkill", "/PID", str(pid)], capture_output=True).returncode == 0
    signal_tree(pid, signal.SIGTERM)
    return True


def signal_tree(pid: int, number: int) -> None:
    try:
        os.killpg(pid, number)
    except OSError:
        try:
            os.kill(pid, number)
        except ProcessLookupError:
            pass


def end_tree(pid: int) -> None:
    if IS_WINDOWS:
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    else:
        signal_tree(pid, signal.SIGKILL)


def stop_app(state: dict) -> str:
    """`none`: nothing of ours runs. `closed`: it closed by itself. `ended`: by force, after it had time to close."""
    pid = state.get("pid")
    if not alive(pid):
        return "none"
    url = state.get("url")
    info = Client(url, timeout=5).probe_health() if url else None
    if (info or {}).get("pid") != pid and another_program(pid, state):
        return "none"
    # Older releases ran a Node launcher: its number is the noted one, and the app it started answers.
    ours = info and (info.get("pid") == pid or same_folder(info.get("appDir"), state.get("app_dir")))
    if ours and ask_to_quit(url):
        if gone_within(pid, QUIT_SECONDS):
            return "closed"
    elif request_close(pid) and gone_within(pid, ASK_SECONDS):
        return "closed"
    end_tree(pid)
    return "ended"
