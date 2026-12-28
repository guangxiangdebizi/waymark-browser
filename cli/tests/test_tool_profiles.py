"""The three things the command line has to do with the MCP contract (issue #104): `mcp --profile`, `ui --focus-policy`,
and `doctor --mcp-endpoint` for an address that names a tool profile."""
from __future__ import annotations

import contextlib
import io
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from waymark_browser import bridge, cli, endpoints


class Recorder(BaseHTTPRequestHandler):
    """Answers like Waymark: the ui_config tool refuses focusPolicy (src/mcp/tools/uiConfig.ts), the settings route takes it."""
    seen: list = []

    def log_message(self, *args):
        pass

    def _send(self, value):
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send({"ok": True, "version": "1.0.0", "pid": 1, "startedAt": "now"})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Recorder.seen.append((self.path, self.headers.get("X-Waymark-Tool-Profile"), body))
        if self.path == "/api/ui-config":
            return self._send({"focusPolicy": body["focusPolicy"]})
        if body.get("method") != "tools/call":
            return self._send({"jsonrpc": "2.0", "id": body.get("id"), "result": {"tools": []}})
        refused = "focusPolicy" in body["params"]["arguments"]
        self._send({"jsonrpc": "2.0", "id": body["id"], "result": {"isError": refused, "content": [{"type": "text", "text": json.dumps({"error": "human-only"} if refused else {"preset": "simple"})}]}})


class ToolProfileTests(unittest.TestCase):
    def setUp(self):
        Recorder.seen = []
        server = ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_address[1]}"

    def run_cli(self, *argv):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main([*argv, "--url", self.url])
        return code, out.getvalue()

    def bridge_sends(self, *argv):
        def serve(client, on_down=None):
            client.post_rpc({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            return 0
        with patch.object(bridge, "serve", side_effect=serve):
            self.assertEqual(self.run_cli("mcp", *argv)[0], 0)
        return [profile for path, profile, _ in Recorder.seen if path == "/mcp"]

    def test_bridge_asks_for_the_tool_profile(self):
        self.assertEqual(self.bridge_sends("--profile", "core"), ["core"])

    def test_bridge_without_a_profile_sends_what_it_did(self):
        self.assertEqual(self.bridge_sends(), [None])

    def test_bridge_reads_the_profile_of_an_address_copied_from_the_console(self):
        # The console shows http://127.0.0.1:9510/mcp?profile=extended (#184); taken whole, it was no address at all.
        whole, self.url = self.url, self.url + "/mcp?profile=extended"
        self.assertEqual(self.bridge_sends(), ["extended"])
        Recorder.seen = []
        self.assertEqual(self.bridge_sends("--profile", "core"), ["core"], "what is said beside it wins")
        Recorder.seen = []
        self.url = whole + "/mcp?agent=me"
        self.assertEqual(self.bridge_sends(), [None])

    def test_other_commands_take_that_address_too(self):
        self.url += "/mcp?profile=extended"
        self.assertEqual(self.run_cli("ui", "--preset", "simple")[0], 0)
        self.assertEqual(Recorder.seen[-1][:2], ("/mcp", None))

    def test_focus_policy_goes_to_the_settings_route(self):
        for argv in (["ui"], ["ui", "update"]):
            Recorder.seen = []
            code, out = self.run_cli(*argv, "--focus-policy", "follow-agent")
            self.assertEqual((code, json.loads(out)), (0, {"focusPolicy": "follow-agent"}))
            self.assertEqual([(path, body) for path, _, body in Recorder.seen], [("/api/ui-config", {"focusPolicy": "follow-agent"})])

    def test_other_interface_settings_still_go_through_the_tool(self):
        self.run_cli("ui", "--preset", "simple")
        path, _, body = Recorder.seen[-1]
        self.assertEqual((path, body["params"]), ("/mcp", {"name": "ui_config", "arguments": {"action": "update", "preset": "simple"}}))

    def test_doctor_takes_an_address_with_a_tool_profile(self):
        info = {"pid": 1, "startedAt": "now", "version": "1.0.0"}
        (row,), steps = endpoints.endpoint_rows(self.url, info, f"{self.url}/mcp?profile=extended")
        self.assertTrue(row[2], row)
        self.assertEqual(steps, [])


if __name__ == "__main__":
    unittest.main()
