"""Tests for v0.20.0 CLI doctor daemon version-skew detection (#44)."""
from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from waymark_browser import __version__, app, cli
from waymark_browser.client import Client


class DoctorVersionSkewTests(unittest.TestCase):
    def _run_doctor(self, app_dir: Path, payload: dict | None):
        buf = io.StringIO()
        with patch.object(app, "find_app_dir", return_value=app_dir), \
             patch.object(app, "node_version", return_value=(22, 12, 0)), \
             patch.object(app, "tool", return_value="npm"), \
             patch.object(app, "has_ddddocr", return_value=True), \
             patch.object(Client, "probe_health", return_value=payload), \
             contextlib.redirect_stdout(buf):
            code = app.doctor(None, "http://127.0.0.1:9541")
        return code, buf.getvalue()

    def test_doctor_warns_and_fails_when_daemon_version_differs_from_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = Path(tmp) / "app020"
            (app_dir / "dist" / "app").mkdir(parents=True)
            (app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
            code, out = self._run_doctor(app_dir, {
                "ok": True,
                "version": "0.9.0",
                "appDir": "C:\\Users\\alice\\.waymark\\app-old",
                "pid": 32392,
                "startedAt": "2026-12-12T03:08:19.000Z",
            })
            self.assertEqual(code, 1)
            self.assertIn("!!  Version sync", out)
            self.assertIn("v0.9.0", out)
            self.assertIn(f"v{__version__}", out)
            self.assertIn("restart the Waymark instance on http://127.0.0.1:9541", out)

    def test_doctor_passes_when_daemon_version_and_app_dir_match(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = (Path(tmp) / "app020").resolve()
            (app_dir / "dist" / "app").mkdir(parents=True)
            (app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
            with patch.dict("os.environ", {"DISPLAY": ":99"}):
                code, out = self._run_doctor(app_dir, {
                    "ok": True,
                    "version": __version__,
                    "appDir": str(app_dir),
                    "pid": 14568,
                    "startedAt": "2026-12-13T07:00:00.000Z",
                })
            self.assertEqual(code, 0, out)
            self.assertIn("OK  Version sync", out)
            self.assertIn(f"in sync (v{__version__})", out)

    def test_doctor_passes_when_daemon_offline(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = (Path(tmp) / "app020").resolve()
            (app_dir / "dist" / "app").mkdir(parents=True)
            (app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
            with patch.dict("os.environ", {"DISPLAY": ":99"}):
                code, out = self._run_doctor(app_dir, None)
            self.assertEqual(code, 0, out)
            self.assertNotIn("Version sync", out)

    def test_targeted_upload_cli_maps_to_mcp_target_fields(self):
        with patch("waymark_browser.cli.Client") as client:
            args = cli.build_parser().parse_args([
                "upload", "--selector", ".semi-upload-hidden-input", "--text", "上传", "--nth", "0", "video.mp4"
            ])
            client.return_value.call.return_value = {"ok": True}
            self.assertEqual(cli.run(args), 0)
            client.return_value.call.assert_called_once_with(
                "upload", {"files": ["video.mp4"], "selector": ".semi-upload-hidden-input", "text": "上传", "nth": 0}
            )


if __name__ == "__main__":
    unittest.main()
