"""Per-test WAYMARK_HOME isolation for pytest runs (#38)."""
from __future__ import annotations

import pytest

try:
    from ._hermetic import REAL_DEFAULT_HOME, ensure_isolated_waymark_home
except ImportError:  # pragma: no cover
    from _hermetic import REAL_DEFAULT_HOME, ensure_isolated_waymark_home

ensure_isolated_waymark_home()


@pytest.fixture(autouse=True)
def isolated_waymark_home(tmp_path, monkeypatch):
    real_install = REAL_DEFAULT_HOME / "install.json"
    before = real_install.read_bytes() if real_install.exists() else None
    home = tmp_path / "waymark-home"
    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("WAYMARK_HOME", str(home))
    monkeypatch.delenv("WAYMARK_APP_DIR", raising=False)
    yield home
    after = real_install.read_bytes() if real_install.exists() else None
    assert after == before, f"CLI test modified real {real_install}"
