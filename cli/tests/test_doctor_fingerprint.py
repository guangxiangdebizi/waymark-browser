"""Tests for `waymark doctor fingerprint` and local browser engine listing (#98)."""
from __future__ import annotations

import contextlib
import io
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from waymark_browser import __version__, app, cli, doctor_fingerprint


def _probe_server(payload: dict, status: int = 200):
    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            seen.append(self.path)
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}", seen


class DoctorFingerprintCliTests(unittest.TestCase):
    def test_doctor_fingerprint_json_pass_and_profile_query(self):
        report = {
            "profile": "work",
            "engine": "chrome",
            "mode": "live-browser-probe",
            "checks": [
                {"id": "webdriver", "status": "pass", "detail": "navigator.webdriver is false"},
                {"id": "webrtc_no_rfc1918", "status": "not_verified", "detail": "direct profile"},
            ],
            "summary": {"total": 2, "pass": 1, "fail": 0, "notVerified": 1, "ok": True},
            "notVerifiedReasons": {"tls_ja3_ja4": "Out of scope for offline loopback HTTP probe"},
        }
        server, url, seen = _probe_server(report)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            args = cli.build_parser().parse_args(["doctor", "fingerprint", "--profile", "work", "--json", "--url", url])
            code = cli.run(args)
        self.assertEqual(code, 0)
        parsed = json.loads(buf.getvalue())
        self.assertEqual(parsed["profile"], "work")
        self.assertEqual(parsed["mode"], "live-browser-probe")
        self.assertEqual(seen, ["/api/doctor/fingerprint?profile=work"])

    def test_doctor_fingerprint_text_output_and_nonzero_exit_on_fail(self):
        report = {
            "profile": "default",
            "engine": "edge",
            "mode": "live-browser-probe",
            "checks": [
                {"id": "webdriver", "status": "pass", "detail": "navigator.webdriver is false"},
                {"id": "no_wm_globals", "status": "fail", "detail": "detected leaked __wmLeak"},
                {"id": "profile_isolation", "status": "not_verified", "detail": "single-profile run"},
            ],
            "summary": {"total": 3, "pass": 1, "fail": 1, "notVerified": 1, "ok": False},
            "notVerifiedReasons": {
                "profile_isolation": "single-profile run",
                "tls_ja3_ja4": "Out of scope",
            },
        }
        server, url, _ = _probe_server(report)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            args = cli.build_parser().parse_args(["--url", url, "doctor", "fingerprint"])
            code = cli.run(args)
        out = buf.getvalue()
        self.assertEqual(code, 1)
        self.assertIn("PASS", out)
        self.assertIn("FAIL", out)
        self.assertIn("NOT_VERIFIED", out)
        self.assertIn("no_wm_globals", out)
        self.assertIn("Explicitly Not Verified", out)
        self.assertIn("tls_ja3_ja4", out)

    def test_doctor_fingerprint_unreachable_server_gives_hint(self):
        server, dead_url, _ = _probe_server({})
        server.shutdown()
        server.server_close()

        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            args = cli.build_parser().parse_args(["doctor", "fingerprint", "--url", dead_url])
            code = cli.run(args)
        self.assertNotEqual(code, 0)
        self.assertIn("waymark start", err.getvalue())

    def test_plain_doctor_lists_detected_local_engines(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app_dir = root / "app"
            (app_dir / "dist" / "app").mkdir(parents=True)
            (app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
            fake_chrome = root / "pf" / "Google" / "Chrome" / "Application" / "chrome.exe"
            fake_edge = root / "pf86" / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            fake_electron = app_dir / "node_modules" / "electron" / "dist" / "electron.exe"
            for item in (fake_chrome, fake_edge, fake_electron):
                item.parent.mkdir(parents=True, exist_ok=True)
                item.write_text("", encoding="utf-8")

            detected = doctor_fingerprint.detect_local_engines(
                app_dir,
                platform_name="win32",
                env={
                    "PROGRAMFILES": str(root / "pf"),
                    "PROGRAMFILES(X86)": str(root / "pf86"),
                    "LOCALAPPDATA": str(root / "local"),
                },
                which=lambda _name: None,
            )
            self.assertEqual(detected["chrome"], str(fake_chrome))
            self.assertEqual(detected["edge"], str(fake_edge))
            self.assertEqual(detected["electron"], str(fake_electron))
            self.assertIsNone(detected["firefox"])

            buf = io.StringIO()
            with patch.object(app, "find_app_dir", return_value=app_dir), \
                 patch.object(app, "node_version", return_value=(22, 13, 0)), \
                 patch.object(app, "tool", return_value="npm"), \
                 patch.object(app, "has_ddddocr", return_value=True), \
                 patch.object(app, "doctor_engines_row", return_value=("Engines", "chrome, edge, electron", True)), \
                 patch.object(app.Client, "probe_health", return_value=None), \
                 patch.dict("os.environ", {"DISPLAY": ":99"}), \
                 contextlib.redirect_stdout(buf):
                code = app.doctor(None, "http://127.0.0.1:9549")
            self.assertEqual(code, 0)
            self.assertIn("OK  Engines", buf.getvalue())
            self.assertIn("chrome, edge, electron", buf.getvalue())


class DoctorEngineFreshnessTest(unittest.TestCase):
    """#99: doctor reads installed engines, versions and freshness from the running app's engine registry."""

    def test_stale_engine_is_flagged_from_health(self) -> None:
        health = {"engines": [
            {"id": "chrome", "executablePath": "/usr/bin/google-chrome", "version": "158.0.8127.18", "freshness": "current"},
            {"id": "chromium", "executablePath": "/opt/chromium/chrome", "version": "155.0.7900.2", "freshness": "stale"},
            {"id": "edge", "label": "Microsoft Edge"},
        ]}
        name, text, ok = doctor_fingerprint.doctor_engines_row(None, health)
        self.assertEqual(name, "Engines")
        self.assertFalse(ok)
        self.assertIn("chromium 155.0.7900.2 - stale", text)
        self.assertIn("chrome 158.0.8127.18", text)
        self.assertNotIn("edge", text)

    def test_current_engines_pass(self) -> None:
        health = {"engines": [{"id": "chrome", "executablePath": "/c", "version": "158.0.1.2", "freshness": "current"}]}
        self.assertTrue(doctor_fingerprint.doctor_engines_row(None, health)[2])


if __name__ == "__main__":
    unittest.main()
