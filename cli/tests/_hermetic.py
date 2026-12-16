"""Global test sandbox for WAYMARK_HOME so CLI tests never mutate the user's real ~/.waymark directory (#38)."""
from __future__ import annotations

import atexit
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

REAL_DEFAULT_HOME = (Path.home() / ".waymark").resolve()
_SESSION_HOME: str | None = None


def _points_at_real_home(value: str | None) -> bool:
    if not value:
        return True
    try:
        return Path(value).expanduser().resolve() == REAL_DEFAULT_HOME
    except OSError:
        return False


def ensure_isolated_waymark_home() -> Path:
    """Guarantee WAYMARK_HOME points at a temporary directory for this test process."""
    global _SESSION_HOME
    current = os.environ.get("WAYMARK_HOME")
    if _points_at_real_home(current):
        if _SESSION_HOME is None or not Path(_SESSION_HOME).exists():
            _SESSION_HOME = tempfile.mkdtemp(prefix="wm-cli-test-home-")
            atexit.register(shutil.rmtree, _SESSION_HOME, True)
        os.environ["WAYMARK_HOME"] = _SESSION_HOME
        return Path(_SESSION_HOME)
    return Path(current).expanduser().resolve()


def use_temporary_home(test: unittest.TestCase) -> Path:
    """Bind a per-test temporary WAYMARK_HOME (and clear WAYMARK_APP_DIR) on a TestCase."""
    ensure_isolated_waymark_home()
    temp = tempfile.TemporaryDirectory()
    test.addCleanup(temp.cleanup)
    env = patch.dict(os.environ, {"WAYMARK_HOME": temp.name})
    env.start()
    test.addCleanup(env.stop)
    os.environ.pop("WAYMARK_APP_DIR", None)
    return Path(temp.name)
