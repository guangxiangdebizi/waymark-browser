"""Fail-closed verification of a published Waymark release (#115).

A release publishes `SHA256SUMS.txt`, `build-manifest.json` and its artifacts (scripts/release_archive.py makes them).
Nothing is installed unless every link holds: the sums name the manifest, the manifest names the requested tag, and
the artifact has the size and SHA-256 both of them state. A missing or malformed file is a refusal, never a fallback.

    python -m waymark_browser.verify_release v0.30.0      # download a published release and check every artifact
"""
from __future__ import annotations

import hashlib
import http.client
import json
import os
import platform
import re
import ssl
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

REPO = "guangxiangdebizi/waymark-browser"
SUMS_NAME = "SHA256SUMS.txt"
MANIFEST_NAME = "build-manifest.json"
MANIFEST_SCHEMA = 1
METADATA_LIMIT = 1024 * 1024
CHUNK = 256 * 1024

TAG = re.compile(r"v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)")
SUM_LINE = re.compile(r"([0-9a-f]{64}) [ *](\S.*)")
SAFE_NAME = re.compile(r"[0-9A-Za-z][0-9A-Za-z._+-]*")
SEMVER = re.compile(r"(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?")
ARCHITECTURES = {"x86_64": "x64", "amd64": "x64", "x64": "x64", "arm64": "arm64", "aarch64": "arm64"}
PLATFORMS = {"win32": "windows", "darwin": "macos", "linux": "linux"}


class VerificationError(SystemExit):
    """The download is not the published release: nothing was installed."""


class Unreachable(SystemExit):
    """The server could not be reached at all (network, proxy, TLS), as opposed to a file that does not exist."""


class NotPublished(SystemExit):
    """The server answered 404."""


# ---------------------------------------------------------------- versions and platforms
def version_key(version: str) -> tuple:
    """Semantic-version precedence; a pre-release sorts before its release."""
    found = SEMVER.fullmatch(version.strip())
    if not found:
        raise VerificationError(f"Not a release version: {version!r}")
    numbers = tuple(int(part) for part in found.group(1, 2, 3))
    if not found.group(4):
        return (*numbers, 1, ())
    parts = tuple((0, int(part), "") if part.isdigit() else (1, 0, part) for part in found.group(4).split("."))
    return (*numbers, 0, parts)


def refuse_downgrade(current: str | None, target: str | None, allow: bool = False) -> None:
    """Refuse a target older than the installed version, or one that does not say what it is."""
    if allow or not current:
        return
    if not target:
        raise VerificationError(f"Refusing to replace Waymark {current} with a source that names no version. Pass --allow-downgrade to do it anyway.")
    if version_key(target) < version_key(current):
        raise VerificationError(f"Refusing to downgrade Waymark {current} to {target}: an older release may not read newer data. "
                                "Pass --allow-downgrade to do it anyway.")


def this_platform() -> tuple[str, str]:
    machine = platform.machine().lower()
    return PLATFORMS.get(sys.platform, sys.platform), ARCHITECTURES.get(machine, machine)


def select_artifact(manifest: dict, kind: str, host: tuple[str, str] | None = None) -> dict:
    """The one artifact of `kind` this computer can use. Artifacts for another system or architecture do not count."""
    system, arch = host or this_platform()
    fits = [item for item in manifest["artifacts"] if item["kind"] == kind
            and item["platform"] in ("any", system) and item["arch"] in ("any", arch)]
    if len(fits) != 1:
        offered = ", ".join(f"{item['name']} ({item['platform']}/{item['arch']})" for item in manifest["artifacts"]) or "none"
        raise VerificationError(f"Release {manifest['tag']} has {len(fits)} {kind} artifacts for {system}/{arch}, expected one. Published: {offered}")
    return fits[0]


# ---------------------------------------------------------------- sums and manifest
def parse_sums(text: str) -> dict[str, str]:
    """`sha256sum` output as {name: digest}. One unreadable line makes the whole file worthless."""
    sums: dict[str, str] = {}
    for number, line in enumerate(text.splitlines(), 1):
        found = SUM_LINE.fullmatch(line)
        if not found or not SAFE_NAME.fullmatch(found.group(2)) or found.group(2) in sums:
            raise VerificationError(f"{SUMS_NAME} line {number} is not a valid, unique checksum")
        sums[found.group(2)] = found.group(1)
    if not sums:
        raise VerificationError(f"{SUMS_NAME} is empty")
    return sums


def _artifact_problem(item: object, sums: dict[str, str]) -> str | None:
    if not isinstance(item, dict) or not all(isinstance(item.get(key), str) for key in ("name", "sha256", "kind", "platform", "arch")):
        return "an artifact entry is incomplete"
    if not isinstance(item.get("size"), int) or item["size"] <= 0:
        return f"{item['name']} has no size"
    if sums.get(item["name"]) != item["sha256"]:
        return f"{item['name']} has another hash in {SUMS_NAME}"
    return None


def parse_manifest(raw: bytes, sums: dict[str, str], tag: str | None) -> dict:
    """The build manifest, once the sums vouch for it and it describes `tag` completely."""
    if sums.get(MANIFEST_NAME) != hashlib.sha256(raw).hexdigest():
        raise VerificationError(f"{MANIFEST_NAME} does not match {SUMS_NAME}")
    try:
        manifest = json.loads(raw)
    except ValueError as error:
        raise VerificationError(f"{MANIFEST_NAME} is not JSON: {error}") from None
    if not isinstance(manifest, dict) or manifest.get("schema") != MANIFEST_SCHEMA:
        raise VerificationError(f"{MANIFEST_NAME} has an unknown format; update the waymark CLI")
    if manifest.get("tag") != tag:
        raise VerificationError(f"{MANIFEST_NAME} describes {manifest.get('tag')}, not {tag}")
    if tag is not None and f"v{manifest.get('version')}" != tag:
        raise VerificationError(f"{MANIFEST_NAME} names version {manifest.get('version')} for {tag}")
    if not re.fullmatch(r"[0-9a-f]{40}", str(manifest.get("commit"))):
        raise VerificationError(f"{MANIFEST_NAME} names no full commit")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list) or not artifacts:
        raise VerificationError(f"{MANIFEST_NAME} lists no artifacts")
    for item in artifacts:
        problem = _artifact_problem(item, sums)
        if problem:
            raise VerificationError(f"{MANIFEST_NAME}: {problem}")
    if {item["name"] for item in artifacts} | {MANIFEST_NAME} != set(sums) or len(artifacts) + 1 != len(sums):
        raise VerificationError(f"{MANIFEST_NAME} and {SUMS_NAME} do not list the same files")
    return manifest


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(CHUNK), b""):
            digest.update(block)
    return digest.hexdigest()


def verify_authenticode(path: Path, *, runner=subprocess.run) -> str:
    """Windows executables: a signature that is present must be valid. Returns `Valid`, `NotSigned` or `skipped`."""
    if path.suffix.lower() not in (".exe", ".msi", ".dll") or sys.platform != "win32":
        return "skipped"
    command = ["powershell", "-NoProfile", "-NonInteractive", "-Command",
               "(Get-AuthenticodeSignature -LiteralPath $env:WAYMARK_VERIFY_FILE).Status.ToString()"]
    try:
        done = runner(command, capture_output=True, text=True, errors="replace", timeout=60, env={**os.environ, "WAYMARK_VERIFY_FILE": str(path)})
    except (OSError, subprocess.SubprocessError) as error:
        raise VerificationError(f"Could not check the Authenticode signature of {path.name}: {error}") from None
    status = done.stdout.strip()
    if done.returncode or status not in ("Valid", "NotSigned"):
        raise VerificationError(f"The Authenticode signature of {path.name} is not valid ({status or 'no answer'})")
    return status


def check_artifact(path: Path, item: dict) -> None:
    if path.stat().st_size != item["size"] or sha256_file(path) != item["sha256"]:
        raise VerificationError(f"{item['name']} does not match its published SHA-256; it was not installed")
    if verify_authenticode(path) == "NotSigned" and item.get("signature"):
        raise VerificationError(f"{item['name']} was published signed but carries no signature")


def verify_directory(folder: Path, tag: str | None) -> dict:
    """Check release files already on disk: the sums, the manifest and every artifact it lists."""
    for name in (SUMS_NAME, MANIFEST_NAME):
        if not (folder / name).is_file():
            raise VerificationError(f"{folder}: missing {name}")
    manifest = parse_manifest((folder / MANIFEST_NAME).read_bytes(), parse_sums((folder / SUMS_NAME).read_text(encoding="utf-8")), tag)
    for item in manifest["artifacts"]:
        if not (folder / item["name"]).is_file():
            raise VerificationError(f"{folder}: missing {item['name']}")
        check_artifact(folder / item["name"], item)
    return manifest


# ---------------------------------------------------------------- downloads
def certificate_hint(error: urllib.error.URLError) -> str:
    # python.org's macOS installer leaves Python without CA certificates until its "Install Certificates" command runs.
    if sys.platform == "darwin" and isinstance(error.reason, ssl.SSLCertVerificationError):
        folder = f"/Applications/Python {sys.version_info[0]}.{sys.version_info[1]}"
        return (f'\nThis Python cannot verify HTTPS certificates. If it came from python.org, run "{folder}/Install Certificates.command" '
                "once, or install the CLI with Homebrew's Python (pipx install waymark-browser).")
    return ""


def fetch(url: str, target: Path, label: str, limit: int | None = None) -> Path:
    """Download to `target`. The bytes sit in `<target>.part` until complete; a failure leaves neither file."""
    part = target.with_name(target.name + ".part")
    try:
        with urllib.request.urlopen(url, timeout=120) as response, open(part, "wb") as output:
            if not str(response.geturl()).startswith("https://"):
                raise VerificationError(f"{label}: redirected to an address without HTTPS")
            size = 0
            for block in iter(lambda: response.read(CHUNK), b""):
                size += len(block)
                if limit is not None and size > limit:
                    raise VerificationError(f"{label} is larger than the {limit} bytes published for it")
                output.write(block)
            expected = response.headers.get("Content-Length")
            if expected and expected.isdigit() and int(expected) != size:
                raise Unreachable(f"Could not download {label}: the connection ended after {size} of {expected} bytes")
        os.replace(part, target)
        return target
    except urllib.error.HTTPError as error:
        failure = NotPublished if error.code == 404 else SystemExit
        raise failure(f"Could not download {label}: {error}") from error
    except urllib.error.URLError as error:
        raise Unreachable(f"Could not download {label}: {error.reason}{certificate_hint(error)}") from error
    except (OSError, http.client.HTTPException) as error:  # the second when the connection ends in the middle of a chunked answer
        raise Unreachable(f"Could not download {label}: {error or type(error).__name__}") from error
    finally:
        part.unlink(missing_ok=True)


def release_url(tag: str, name: str) -> str:
    return f"https://github.com/{REPO}/releases/download/{tag}/{name}"


def fetch_manifest(tag: str, folder: Path) -> dict:
    """Download and check the release's sums and manifest."""
    try:
        sums = fetch(release_url(tag, SUMS_NAME), folder / SUMS_NAME, f"{REPO}@{tag} {SUMS_NAME}", METADATA_LIMIT)
        raw = fetch(release_url(tag, MANIFEST_NAME), folder / MANIFEST_NAME, f"{REPO}@{tag} {MANIFEST_NAME}", METADATA_LIMIT)
    except NotPublished as error:
        raise VerificationError(f"{tag} cannot be verified, so it was not installed: no such release, or it was published without checksums.\n"
                                f"{error}\nTo install this source unverified, pass: --ref {tag} --allow-unverified") from None
    try:
        text = sums.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        raise VerificationError(f"{SUMS_NAME} is not text") from None
    return parse_manifest(raw.read_bytes(), parse_sums(text), tag)


def fetch_artifact(tag: str, item: dict, folder: Path) -> Path:
    path = fetch(release_url(tag, item["name"]), folder / item["name"], f"{REPO}@{tag} {item['name']}", item["size"])
    try:
        check_artifact(path, item)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return path


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1 or not TAG.fullmatch(args[0]):
        print("usage: python -m waymark_browser.verify_release vX.Y.Z", file=sys.stderr)
        return 2
    with tempfile.TemporaryDirectory(prefix="waymark-verify-") as temp:
        manifest = fetch_manifest(args[0], Path(temp))
        for item in manifest["artifacts"]:
            fetch_artifact(args[0], item, Path(temp))
            print(f"ok  {item['sha256']}  {item['name']}")
    print(f"{args[0]}: {len(manifest['artifacts'])} artifacts verified, built from {manifest['commit']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
