import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from waymark_browser import WaymarkClient, identity, routing
from waymark_browser.client import NotRunningError, WaymarkError


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.client_address, self.path, self.headers, req))
        name = req["params"]["name"]
        if name == "lost":
            self.close_connection = True
            return
        result = {"id": req["id"], "result": {"content": [{"type": "text", "text": "2"}]}}
        failed = name == "blocked"
        data = json.dumps({"error": "denied"} if failed else result).encode()
        self.send_response(403 if failed else 200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class ClientTests(unittest.TestCase):
    def setUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.requests = []
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}/mcp"

    def test_shared_connection_and_cli_headers(self):
        with WaymarkClient(self.url, agent="report", session="daily", window="work") as client:
            for _ in range(5):
                self.assertEqual(client.call("evaluate", {"expression": "1+1"}), 2)
        self.assertEqual(len({addr for addr, *_ in self.server.requests}), 1)
        expected = identity.detect("report", "daily", "work").headers()
        for i, (_, path, headers, req) in enumerate(self.server.requests, 1):
            self.assertEqual(path, "/mcp")
            self.assertEqual(req["method"], "tools/call")
            self.assertEqual(req["id"], i)
            for key, value in expected.items():
                self.assertEqual(headers.get(key), value)
            self.assertEqual(headers.get("X-Waymark-Stateless"), "1")

    def test_session_fallback(self):
        with patch.dict(os.environ, {}, clear=True), WaymarkClient(self.url) as client:
            self.assertEqual(client.headers["X-Waymark-Session"], f"terminal-{os.getppid()}")

    def test_error_does_not_repeat_or_poison_the_next_call(self):
        with WaymarkClient(self.url) as client:
            with self.assertRaises(NotRunningError):
                client.call("lost")
            with self.assertRaisesRegex(WaymarkError, "HTTP 403: denied"):
                client.call("blocked")
            self.assertEqual(client.call("evaluate"), 2)
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests], ["lost", "blocked", "evaluate"])

    def test_two_real_listeners_remain_isolated_across_promotion_and_rollback(self):
        other = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        other.requests = []
        threading.Thread(target=other.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(other.server_close)
        self.addCleanup(other.shutdown)
        with tempfile.TemporaryDirectory() as tmp, patch.object(Path, "home", return_value=Path(tmp)), \
                patch.dict(os.environ, {}, clear=True):
            home = Path(tmp) / ".waymark"
            home.mkdir()
            original, target = self.server.server_port, other.server_port
            routing.promote(home, original)
            with WaymarkClient(session="ongoing") as old:
                old.call("before")
                routing.promote(home, target, expected=original)
                old.call("after")
                with WaymarkClient(session="fresh") as new:
                    new.call("admitted")
                    routing.promote(home, original, expected=target)
                    new.call("after-rollback")
            with WaymarkClient(session="fresh") as same:
                same.call("reconnected")
                with self.assertRaises(NotRunningError):
                    same.call("lost")
                same.call("next")
            with WaymarkClient(session="newest") as latest:
                latest.call("latest")
            with WaymarkClient(self.url, session="fresh") as explicit:
                explicit.call("explicit")
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests],
                         ["before", "after", "latest", "explicit"])
        self.assertEqual([r[3]["params"]["name"] for r in other.requests],
                         ["admitted", "after-rollback", "reconnected", "lost", "next"])
        self.assertEqual(self.server.requests[0][0], self.server.requests[1][0])
        self.assertEqual(other.requests[0][0], other.requests[1][0])
