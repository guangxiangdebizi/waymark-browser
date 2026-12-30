"""waymark doctor --mcp-endpoint (issue #49): an MCP client registered with another instance than the CLI targets is
found by build and process identity, read only, even when the CLI's own version sync passes."""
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

from waymark_browser import __version__, app, cli, endpoints, registrations


def instance(health: dict):
    """A local listener that answers GET /health like a Waymark instance and records every request it gets."""
    requests: list[tuple[str, str]] = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _answer(self):
            requests.append((self.command, self.path))
            body = json.dumps({"ok": True, "mcp": "/mcp", **health}).encode() if self.path == "/health" else b"{}"
            self.send_response(200 if self.path == "/health" else 404)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = do_POST = do_DELETE = _answer

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}", requests


class DoctorEndpointTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.app_dir = (Path(folder.name) / "app020").resolve()
        (self.app_dir / "dist" / "app").mkdir(parents=True)
        (self.app_dir / "dist" / "app" / "launcher.js").write_text("// ok\n", encoding="utf-8")
        self.new = {"version": __version__, "appDir": str(self.app_dir), "pid": 22220, "startedAt": "2026-12-14T05:00:00.000Z"}
        self.old = {"version": "0.11.3", "appDir": "C:\\Users\\someone\\.waymark\\app011", "pid": 11110, "startedAt": "2026-12-01T01:00:00.000Z"}
        for name, health in (("cli", self.new), ("stale", self.old)):
            server, url, requests = instance(health)
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            setattr(self, f"{name}_url", url)
            setattr(self, f"{name}_requests", requests)

    def doctor(self, url: str, mcp_endpoint: str | None):
        out = io.StringIO()
        with patch.object(app, "find_app_dir", return_value=self.app_dir), patch.object(app, "node_version", return_value=(22, 13, 0)), \
             patch.object(app, "tool", return_value="npm"), patch.object(app, "has_ddddocr", return_value=True), \
             patch.dict("os.environ", {"DISPLAY": ":99"}), contextlib.redirect_stdout(out):
            code = cli.run(cli.build_parser().parse_args(["--url", url, "doctor", *(["--mcp-endpoint", mcp_endpoint] if mcp_endpoint else [])]))
        return code, out.getvalue()

    def test_a_stale_registration_on_another_port_is_found_although_version_sync_passes(self):
        code, out = self.doctor(self.cli_url, f"{self.stale_url}/mcp")
        self.assertEqual(code, 1, out)
        self.assertIn(f"OK  Version sync", out)
        self.assertIn(f"in sync (v{__version__})", out)
        self.assertIn("!!  MCP endpoint", out)
        self.assertIn(f"diverged: the MCP endpoint is v0.11.3 at {self.stale_url}/mcp (pid 11110", out)
        self.assertIn(f"the CLI targets v{__version__} at {self.cli_url} (pid 22220", out)
        self.assertIn("Nothing was stopped, restarted or re-registered", out)
        self.assertIn(f"--url {self.stale_url}", out)
        self.assertIn(f'claude mcp add --transport http waymark "{self.cli_url}/mcp?profile=extended"', out)
        self.assertIn("only after its tabs are done", out)
        # Read only: each instance was asked for /health and nothing else, so its tabs and pins are untouched.
        self.assertEqual(set(self.stale_requests), {("GET", "/health")})
        # The one the command line is on also says what it noted about the graphics process (#339).
        self.assertEqual(set(self.cli_requests), {("GET", "/health"), ("GET", "/api/health?graphics=1"), ("GET", "/api/storage")})

    def test_the_same_instance_under_another_loopback_name_passes(self):
        port = self.cli_url.rsplit(":", 1)[1]
        code, out = self.doctor(self.cli_url, f"http://localhost:{port}/mcp")
        self.assertEqual(code, 0, out)
        self.assertIn(f"OK  MCP endpoint", out)
        self.assertIn("same instance as the CLI", out)
        self.assertNotIn("Nothing was stopped", out)

    def test_without_the_option_doctor_compares_nothing(self):
        code, out = self.doctor(self.cli_url, None)
        self.assertEqual(code, 0, out)
        self.assertNotIn("MCP endpoint", out)
        self.assertEqual(self.stale_requests, [])

    def test_a_registration_on_another_instance_is_found_without_the_option(self):
        """#49: doctor reads the local clients' registrations itself, only their url, and compares each endpoint once."""
        home = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__("shutil").rmtree(home, ignore_errors=True))
        (home / ".claude.json").write_text(json.dumps({
            "mcpServers": {"waymark": {"type": "http", "url": f"{self.stale_url}/mcp?profile=extended", "headers": {"Authorization": "Bearer SECRET-TOKEN"}}},
            "projects": {"/work/a": {"mcpServers": {"wm-a": {"type": "http", "url": f"{self.stale_url}/mcp"}, "stdio": {"command": "waymark", "args": ["mcp"]}}}},
        }), encoding="utf-8")
        (home / ".cursor").mkdir()
        (home / ".cursor" / "mcp.json").write_text(json.dumps({"mcpServers": {"waymark": {"url": f"{self.cli_url}/mcp"}, "far": {"url": "https://mcp.example.com/mcp"}}}), encoding="utf-8")
        (home / ".codex").mkdir()
        (home / ".codex" / "config.toml").write_text(f'[mcp_servers.waymark]\nurl = "{self.cli_url}/mcp"\n', encoding="utf-8")
        found = registrations.find(home, home / "project", platform="linux", env={}).registrations
        self.assertEqual(sorted((item.client, item.name, item.scope) for item in found),
                         [("claude-code", "waymark", "user"), ("claude-code", "wm-a", "local"), ("codex", "waymark", "user"), ("cursor", "waymark", "user")])
        self.assertNotIn("SECRET-TOKEN", repr(found))
        out = io.StringIO()
        with patch.object(Path, "home", return_value=home), patch.object(Path, "cwd", return_value=home / "project"), \
             patch.object(app, "find_app_dir", return_value=self.app_dir), patch.object(app, "node_version", return_value=(22, 13, 0)), \
             patch.object(app, "tool", return_value="npm"), patch.object(app, "has_ddddocr", return_value=True), \
             patch.dict("os.environ", {"DISPLAY": ":99"}, clear=True), contextlib.redirect_stdout(out):
            code = cli.run(cli.build_parser().parse_args(["--url", self.cli_url, "doctor"]))
        text = out.getvalue()
        self.assertEqual(code, 1, text)
        stale, own = (url.rsplit(":", 1)[1] for url in (self.stale_url, self.cli_url))
        self.assertRegex(text, rf"!!  MCP at {stale} +claude-code \(waymark\), claude-code \(wm-a\): diverged: the MCP endpoint is v0\.11\.3")
        self.assertRegex(text, rf"OK  MCP at {own} +codex \(waymark\), cursor \(waymark\): same instance as the CLI")
        self.assertIn(f"waymark clients repair --from {stale} --to {own}", text)
        self.assertIn("Nothing was stopped, restarted or re-registered", text)
        self.assertNotIn("SECRET-TOKEN", text)
        self.assertEqual(set(self.stale_requests), {("GET", "/health")})

    def test_an_endpoint_that_does_not_answer_or_a_cli_target_that_is_down(self):
        server, dead, _ = instance({})
        server.shutdown()
        server.server_close()
        code, out = self.doctor(self.cli_url, dead + "/mcp")
        self.assertEqual(code, 1)
        self.assertIn(f"{dead}/mcp does not answer: an MCP client registered there reaches no Waymark", out)
        self.assertNotIn("--url " + dead, out, "no advice to follow an instance that is not there")
        code, out = self.doctor(dead, self.stale_url)
        self.assertEqual(code, 1)
        self.assertIn(f"answers, but the CLI's target {dead} does not", out)

    def test_only_a_local_http_endpoint_is_compared_and_nothing_is_contacted_otherwise(self):
        asked = []
        for endpoint, expected in (("https://waymark.example.com/mcp", "not on this machine"), ("ftp://127.0.0.1/mcp", "not an http(s) URL")):
            rows, steps = endpoints.endpoint_rows(self.cli_url, self.new, endpoint, probe=lambda url: asked.append(url))
            self.assertEqual(len(rows), 1)
            self.assertIn(expected, rows[0][1])
            self.assertFalse(rows[0][2])
            self.assertEqual(steps, [])
        self.assertEqual(asked, [])

    def test_identity_is_the_process_not_the_url(self):
        # Same port, but a restarted process (new pid and start time): a different instance than the one compared.
        restarted = {**self.new, "pid": 33330, "startedAt": "2026-12-14T06:00:00.000Z"}
        row, _ = endpoints.compare(self.cli_url, self.new, self.cli_url + "/mcp", restarted)
        self.assertFalse(row[2])
        # An old build that reports no pid: two ports are two listeners, one port is one.
        bare = {"version": "0.11.3"}
        self.assertFalse(endpoints.same_instance(self.cli_url, self.new, self.stale_url, bare))
        self.assertTrue(endpoints.same_instance("http://127.0.0.1:9510", self.new, "http://localhost:9510", bare))
        self.assertFalse(endpoints.same_instance("http://10.0.0.5:9510", self.new, "http://127.0.0.1:9510", bare))


if __name__ == "__main__":
    unittest.main()
