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
    def _run_doctor(self, app_dir: Path, payload: dict | None, node: tuple = (22, 13, 0), record: dict | None = None, *more: str):
        buf = io.StringIO()
        with patch.object(app, "find_app_dir", return_value=app_dir), \
             patch.object(app, "install_record", return_value=record or {}), \
             patch.object(app, "node_version", return_value=node), \
             patch.object(app, "tool", return_value="npm"), \
             patch.object(app, "has_ddddocr", return_value=True), \
             patch.object(Client, "probe_health", return_value=payload), \
             contextlib.redirect_stdout(buf):
            code = cli.run(cli.build_parser().parse_args(["doctor", "--url", "http://127.0.0.1:9541", *more]))
        return code, buf.getvalue()

    def test_a_node_without_the_database_is_named(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "dist" / "app").mkdir(parents=True)
            (Path(tmp) / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
            code, out = self._run_doctor(Path(tmp), None, node=(22, 12, 0))
            self.assertEqual(code, 1)
            self.assertIn("!!  Node.js", out)
            code, out = self._run_doctor(Path(tmp), None, (22, 12, 0), None, "--json")
            found = json.loads(out)
            self.assertEqual((code, found["ok"]), (1, False))
            self.assertIn({"name": "Node.js", "ok": False, "detail": "22.12.0"}, found["checks"])

    def test_doctor_warns_and_fails_when_daemon_version_differs_from_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            app_dir = Path(tmp) / "app020"
            (app_dir / "dist" / "app").mkdir(parents=True)
            (app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
            code, out = self._run_doctor(app_dir, {
                "ok": True,
                "version": "0.17.0",
                "appDir": "C:\\Users\\ExampleUser\\.waymark\\app017",
                "pid": 32392,
                "startedAt": "2026-12-12T03:08:19.000Z",
            })
            self.assertEqual(code, 1)
            self.assertIn("!!  Version sync", out)
            self.assertIn("v0.17.0", out)
            self.assertIn(f"v{__version__}", out)
            self.assertIn("restart the Waymark instance on http://127.0.0.1:9541", out)

    def test_doctor_brings_the_older_side_along_and_never_sends_an_instance_back(self):
        """#314: every instance ran the new release, and `waymark start` still started the one before."""
        with tempfile.TemporaryDirectory() as tmp:
            old, new = Path(tmp).resolve() / "0.30.0-old", Path(tmp).resolve() / "99.1.0-new"
            for app_dir, version in ((old, "0.30.0"), (new, "99.1.0")):
                (app_dir / "dist" / "app").mkdir(parents=True)
                (app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
                (app_dir / "package.json").write_text(json.dumps({"name": "waymark-browser", "version": version}), encoding="utf-8")
            running = {"ok": True, "version": "99.1.0", "appDir": str(new), "pid": 1, "startedAt": "2026-12-26T00:00:00.000Z"}
            code, out = self._run_doctor(old, running)
            self.assertEqual(code, 1)
            self.assertNotIn("restart the Waymark instance", out)
            self.assertIn(f"`waymark start` would start v0.30.0 ({old})", out)
            by_hand, by_script = "install v99.1.0 of the command line, then run `waymark setup`", f'python "{new / "scripts" / "start_record.py"}" 9541'
            self.assertIn(by_hand, out)
            record = {"port": 9541, "app_dir": str(old)}
            self.assertIn(by_hand, self._run_doctor(old, running, record=record)[1], "a release from before the script")
            (new / "scripts").mkdir()
            (new / "scripts" / "start_record.py").write_text("", encoding="utf-8")
            self.assertIn(by_script, self._run_doctor(old, running, record=record)[1])
            for other in ({"app_dir": str(old)}, {**record, "port": 9570}, {**record, "app_dir": str(new)}):
                with self.subTest(other):  # `waymark setup` names no port; and what it installed comes before any record
                    out = self._run_doctor(old, running, record=other)[1]
                    self.assertIn(by_hand, out)
                    self.assertNotIn("start_record.py", out)
            # It starts the release that runs already, so only the command line is behind.
            self.assertRegex(self._run_doctor(new, running)[1], rf"what runs is newer, .*: this command line is v{__version__} - bring it along: install v99\.1\.0 of the command line\n")
            # The command line may be up to date and the record alone behind.
            code, out = self._run_doctor(old, {**running, "version": __version__})
            self.assertIn(f"this command line is v{__version__} and `waymark start` would start v0.30.0", out)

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
