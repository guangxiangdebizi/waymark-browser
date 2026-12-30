"""Waymark.app on macOS: the Electron that Waymark runs in, under Waymark's own name (#488).

macOS knows a program by the bundle it was started from. So the bundle carries the name, the icon and the identifier, and
it is the one that runs: the icon in Applications, the one in the Dock and the entry in the menu bar are the same program.
"""
from __future__ import annotations

import contextlib
import json
import os
import plistlib
import shutil
import struct
import subprocess
import sys
from pathlib import Path

BUNDLE = "Waymark.app"
IDENTIFIER = "com.guangxiangdebizi.waymark"
STARTER = Path(__file__).with_name("mac_start.mjs")
REGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
# The pictures of icon.ico by their size, as an .icns file calls them: once as they are, once for screens with twice the dots.
ICNS_TYPES = {32: (b"ic11",), 64: (b"ic12",), 128: (b"ic07",), 256: (b"ic08", b"ic13")}


def on_mac() -> bool:
    return sys.platform == "darwin"


def electron_app(app_dir: Path) -> Path:
    """Where Electron's installer puts its bundle. A link to Waymark.app takes its place, so whatever knows this path goes on working."""
    return app_dir / "node_modules" / "electron" / "dist" / "Electron.app"


def record_file(home: Path) -> Path:
    return home / "mac-app.json"


def read_record(home: Path) -> dict:
    try:
        found = json.loads(record_file(home).read_text(encoding="utf-8"))
        return found if isinstance(found, dict) else {}
    except (OSError, ValueError):
        return {}


def icns(ico: bytes) -> bytes:
    """The PNG pictures of a Windows icon as an icon of macOS."""
    parts = []
    for index in range(struct.unpack_from("<H", ico, 4)[0]):
        width, *_, size, offset = struct.unpack_from("<BBBBHHII", ico, 6 + 16 * index)
        picture = ico[offset:offset + size]
        if picture.startswith(b"\x89PNG"):
            parts += [kind + struct.pack(">I", 8 + size) + picture for kind in ICNS_TYPES.get(width or 256, ())]
    body = b"".join(parts)
    return b"icns" + struct.pack(">I", 8 + len(body)) + body


def _edit(bundle: Path, **values: str) -> None:
    file = bundle / "Contents" / "Info.plist"
    file.write_bytes(plistlib.dumps({**plistlib.loads(file.read_bytes()), **values}))


def name_electron(app_dir: Path, version: str, port: int | None = None, *, run=subprocess.run) -> None:
    """Turns the Electron of this installation into Waymark.app beside it. Its executable keeps its name, as on Windows."""
    electron = electron_app(app_dir)
    if electron.is_symlink() or not electron.is_dir():
        return
    contents, resources = electron / "Contents", electron / "Contents" / "Resources"
    icon = next((file for file in (app_dir / "src/app/icon.ico", app_dir / "dist/app/icon.ico") if file.is_file()), None)
    if icon:
        (resources / "Waymark.icns").write_bytes(icns(icon.read_bytes()))
    _edit(electron, CFBundleName="Waymark", CFBundleDisplayName="Waymark", CFBundleIdentifier=IDENTIFIER,
          CFBundleShortVersionString=version, CFBundleVersion=version, **({"CFBundleIconFile": "Waymark.icns"} if icon else {}))
    for helper in (contents / "Frameworks").glob("Electron Helper*.app"):
        name = helper.stem.replace("Electron", "Waymark")
        _edit(helper, CFBundleName=name, CFBundleDisplayName=name, CFBundleIdentifier=IDENTIFIER + ".helper")
    start = resources / "app"
    start.mkdir(exist_ok=True)
    (start / "package.json").write_text(json.dumps({"name": "waymark", "version": version, "main": "main.mjs"}) + "\n", encoding="utf-8")
    shutil.copyfile(STARTER, start / "main.mjs")
    # Opened from the Dock it has the few folders of launchd on its PATH, and Node.js is in none of them.
    env = {key: os.environ[key] for key in ("PATH", "WAYMARK_HOME") if os.environ.get(key)}
    (start / "start.json").write_text(json.dumps({"command": [sys.executable, "-m", "waymark_browser"], "env": env, "port": port}) + "\n", encoding="utf-8")
    # What was changed no longer fits the signature on Apple silicon; on Intel there was none.
    signed = run(["/usr/bin/codesign", "--force", "--deep", "--sign", "-", str(electron)], capture_output=True, text=True)
    if signed.returncode:
        print(f"Note: Waymark.app could not be signed on this Mac ({(signed.stderr or '').strip()[-300:]}). It runs all the same; macOS may ask for permissions more often.", flush=True)
    bundle = electron.with_name(BUNDLE)
    shutil.rmtree(bundle, ignore_errors=True)
    electron.rename(bundle)
    electron.symlink_to(BUNDLE)


def ours(bundle: Path) -> bool:
    """Whether a Waymark.app is this program, or the icon that install-macos.sh wrote until 0.43."""
    try:
        return plistlib.loads((bundle / "Contents" / "Info.plist").read_bytes()).get("CFBundleIdentifier") in (IDENTIFIER, IDENTIFIER + ".opener")
    except (OSError, ValueError, plistlib.InvalidFileException):
        return False


def check_place(applications: Path) -> None:
    """Before anything is downloaded: another program of this name stays."""
    target = applications / BUNDLE
    if target.exists() and not ours(target):
        raise SystemExit(f"{target} belongs to another program and was not changed. Choose another folder with --applications.")


def place(app_dir: Path, applications: Path, home: Path, port: int | None, *, run=subprocess.run) -> Path:
    """Moves the bundle of this installation into Applications, in place of the one before, and remembers it for the next setup."""
    check_place(applications)
    electron, bundle, target = electron_app(app_dir), electron_app(app_dir).with_name(BUNDLE), applications / BUNDLE
    incoming, leaving = applications / f".{BUNDLE}.new", applications / f".{BUNDLE}.old"
    try:
        applications.mkdir(parents=True, exist_ok=True)
        for rest in (incoming, leaving):
            shutil.rmtree(rest, ignore_errors=True)
        try:
            bundle.rename(incoming)
        except OSError:  # Applications is on another disk
            shutil.copytree(bundle, incoming, symlinks=True)
        if target.exists():
            target.rename(leaving)
        try:
            incoming.rename(target)
        except OSError:
            if leaving.exists():
                leaving.rename(target)
            raise
    except OSError as error:
        if incoming.exists() and not bundle.exists():
            with contextlib.suppress(OSError):
                incoming.rename(bundle)
        raise SystemExit(f"Could not put {target} there ({error.strerror or error}). If macOS said that it kept your Terminal from changing apps, allow it "
                         "under System Settings, Privacy & Security, App Management, and run this again. Or choose a folder of your own: --applications ~/Applications") from error
    shutil.rmtree(leaving, ignore_errors=True)
    shutil.rmtree(bundle, ignore_errors=True)
    electron.unlink()
    electron.symlink_to(target)
    with contextlib.suppress(OSError):  # so that the Finder and the Dock show the new icon and name at once
        os.utime(target)  # Electron's files are all from 1980
        run([REGISTER, "-f", str(target)], capture_output=True)
    record_file(home).write_text(json.dumps({"app_dir": str(app_dir), "applications": str(applications), "port": port}, indent=2) + "\n", encoding="utf-8")
    print(f"Waymark.app is in {applications}", flush=True)
    return target


def missing(app_dir: Path) -> str | None:
    """The person moved Waymark.app or threw it away; Electron would be downloaded again without a word."""
    electron = electron_app(app_dir)
    if on_mac() and electron.is_symlink() and not electron.exists():
        return f"{os.readlink(electron)} is gone. Put it back from the Bin, or run `waymark setup` again."
    return None


def become(pid: int, program: str, port: int | None, timeout: float) -> int:
    """`waymark start --as-process`: Waymark.app was opened and asks how to start (mac_start.mjs).

    Answers with one line of JSON on stdout: what the process has to be started with, or {} when a Waymark runs and its
    window is in front. Everything else goes to stderr, which is shown to the person when there is no answer.
    """
    from . import app
    answer = sys.stdout
    with contextlib.redirect_stdout(sys.stderr):
        plan = app.plan_for(pid, Path(program), port, timeout)
    print(json.dumps(plan), file=answer, flush=True)
    return 0
