"""Files that are there whole or not at all: written beside their place, then put into it."""
from __future__ import annotations

import errno
import os
import secrets
from pathlib import Path
from typing import BinaryIO, Iterable

from .client import WaymarkError


def new_beside(path: Path) -> tuple[BinaryIO, Path]:
    """An empty file in the folder of `path`, for the new content until that is whole.

    tempfile offers the same. But in a folder where this user may not write, Windows answers for each name as if it were
    taken, and tempfile tries two thousand million of them: a command with `--out C:\\shot.png` never came back.
    """
    temporary = path.with_name(f".waymark-{secrets.token_hex(8)}.tmp")
    return os.fdopen(os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600), "wb"), temporary


def write_output(target: str, parts: Iterable[bytes], *, replace: bool = True) -> None:
    """Publish only a complete file, without clobbering a concurrent save unless allowed."""
    path = Path(target)
    if path.is_dir():
        raise IsADirectoryError(errno.EISDIR, "This is a folder; add the name of the file", target)
    if replace:
        # Follow a chosen symlink as a normal write would. Pipes and devices cannot be replaced.
        path = path.resolve()
        if path.exists() and not path.is_file():
            with path.open("wb") as stream:
                stream.writelines(parts)
            return
        if path.exists() and not os.access(path, os.W_OK):
            raise PermissionError(errno.EACCES, os.strerror(errno.EACCES), target)

    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        stream, temporary = new_beside(path)
    except OSError as error:  # named as the person named it
        raise OSError(error.errno, error.strerror, target) from None
    try:
        with stream:
            stream.writelines(parts)
            stream.flush()
            os.fsync(stream.fileno())
        if replace:
            if os.name == "posix" and path.exists():
                os.chmod(temporary, path.stat().st_mode & 0o777)
            try:
                os.replace(temporary, path)
            except PermissionError as error:  # Windows, while another program such as Excel has it open
                raise OSError(error.errno, "The file is open in another program, or may not be changed", target) from None
        elif os.name == "nt":
            os.rename(temporary, path)  # On Windows rename refuses an existing destination.
        else:
            os.link(temporary, path)  # POSIX rename would overwrite the other writer.
    except FileExistsError:
        raise WaymarkError(f"{target} already exists; pass --force to overwrite it") from None
    finally:
        temporary.unlink(missing_ok=True)
