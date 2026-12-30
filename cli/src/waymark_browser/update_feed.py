"""The public stable channel. Neither a Git branch nor a mirror can authorize an update."""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import urllib.error

from . import verify_release as verify


class UpdateError(RuntimeError):
    """An actionable, non-sensitive explanation suitable for persistent status."""


@dataclass(frozen=True)
class Stable:
    tag: str
    release_id: int
    assets: tuple[tuple[str, int], ...]

    @property
    def version(self) -> str:
        return self.tag[1:]


def parse_release(data: dict) -> Stable:
    tag = data.get("tag_name") if isinstance(data, dict) else None
    if (not isinstance(tag, str) or not re.fullmatch(r"v(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", tag)
            or data.get("draft") is not False or data.get("prerelease") is not False
            or type(data.get("id")) is not int or data["id"] <= 0 or not isinstance(data.get("assets"), list)):
        raise UpdateError("No published stable Waymark release was found.")
    names = {verify.SUMS_NAME, verify.MANIFEST_NAME, f"waymark-{tag[1:]}.zip"}
    assets = [(item["name"], item["id"]) for item in data["assets"]
              if isinstance(item, dict) and item.get("state") == "uploaded" and item.get("name") in names
              and type(item.get("id")) is int and item["id"] > 0]
    if len(assets) != len(names) or {name for name, _ in assets} != names:
        raise UpdateError("The latest release is incomplete. Wait for publication to finish.")
    return Stable(tag, data["id"], tuple(sorted(assets)))


def latest() -> Stable:
    with tempfile.TemporaryDirectory(prefix="waymark-channel-") as temp:
        try:
            path = verify.fetch(f"https://api.github.com/repos/{verify.REPO}/releases/latest",
                                Path(temp) / "release.json", "stable channel", verify.METADATA_LIMIT)
            return parse_release(json.loads(path.read_bytes()))
        except (OSError, SystemExit, TypeError, ValueError) as error:
            if isinstance(error, verify.NotPublished):
                raise UpdateError("No published stable Waymark release was found.") from None
            if isinstance(error.__cause__, urllib.error.HTTPError):  # such as 403, when too many asked from this address
                raise UpdateError(f"GitHub refused the request (HTTP {error.__cause__.code}). Nothing is wrong here; ask again later.") from None
            raise UpdateError("Cannot read the official stable channel. Check the connection and retry.") from None


def verifier() -> str:
    exe = shutil.which("gh")
    if not exe:
        raise UpdateError("Install GitHub CLI with attestation verification before enabling automatic updates.")
    return str(Path(exe).resolve())


def _gh(folder: Path, *args: str) -> bool:
    try:
        result = subprocess.run([verifier(), *args], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                cwd=folder, env=dict(os.environ, GH_HOST="github.com", GH_PROMPT_DISABLED="1"),
                                timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        raise UpdateError("GitHub CLI did not complete. Check gh and connectivity.") from None
    return result.returncode == 0


def attest(path: Path, tag: str, commit: str) -> None:
    # An attested manifest binds the archive digest, source commit and tag. A checksum alone does not.
    if not _gh(path.parent, "attestation", "verify", str(path), "--repo", verify.REPO,
               "--signer-workflow", f"{verify.REPO}/.github/workflows/release.yml",
               "--source-ref", f"refs/tags/{tag}", "--source-digest", commit, "--deny-self-hosted-runners"):
        raise UpdateError("Release attestation failed. Update GitHub CLI, check gh auth status and the release workflow.")


def _verified_source(release: Stable, folder: Path) -> dict:
    try:
        manifest = verify.fetch_manifest(release.tag, folder)
        item = verify.select_artifact(manifest, "source")
        if item["name"] != f"waymark-{release.version}.zip":
            raise UpdateError("The source archive is not the one listed by the stable channel.")
        attest(folder / verify.MANIFEST_NAME, release.tag, manifest["commit"])
        return item
    except verify.VerificationError:
        raise UpdateError("The release manifest failed verification.") from None
    except (OSError, SystemExit, ValueError, TypeError):
        raise UpdateError("Cannot read the release manifest. Check the connection and retry.") from None


def preflight() -> None:
    """Exercise the worker's proof check before installing a timer, without fetching or running code."""
    if not shutil.which("node"):
        raise UpdateError("Install Node.js and make node available on PATH for the signed-in Windows user.")
    with tempfile.TemporaryDirectory(prefix="waymark-preflight-") as temp:
        folder = Path(temp)
        if not _gh(folder, "auth", "status", "--active", "--hostname", "github.com"):
            raise UpdateError("Cannot confirm GitHub access. Check connectivity and run gh auth login --hostname github.com "
                              "as the signed-in Windows user before enabling updates.")
        _verified_source(latest(), folder)


def download(release: Stable, folder: Path) -> Path:
    item = _verified_source(release, folder)
    try:
        return verify.fetch_artifact(release.tag, item, folder)
    except verify.VerificationError:
        raise UpdateError("The source archive failed verification.") from None
    except (OSError, SystemExit, ValueError, TypeError):
        raise UpdateError("Release download failed. Check the connection and retry.") from None
