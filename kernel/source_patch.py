"""Use Chromium's LF working-tree convention in both a scratch directory and a checkout."""
from pathlib import Path
import subprocess
import tempfile


def apply(folder: Path, patch: bytes):
    subprocess.run(["git", "-c", "core.autocrlf=false", "-c", "core.eol=lf",
                    "apply", "--whitespace=error", "-"], cwd=folder, input=patch,
                   capture_output=True, timeout=30, check=True)


def patched_bytes(source: str, data: bytes, patch: bytes) -> bytes:
    with tempfile.TemporaryDirectory(prefix="wm-source-") as td:
        root = Path(td)
        target = root / source
        if not target.resolve().is_relative_to(root.resolve()):
            raise ValueError("source outside scratch directory")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
        apply(root, patch)
        return target.read_bytes()
