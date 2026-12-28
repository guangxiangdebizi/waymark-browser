"""#112: the command line, the SDK and the stdio bridge go on working when Waymark requires tokens."""
import io
import json
import os
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from waymark_browser import WaymarkClient, access, bridge, cli
from waymark_browser.client import Client, WaymarkError, exit_code
from waymark_browser.commands import tokens_cmd

try:
    from ._hermetic import use_temporary_home
except ImportError:  # `unittest discover -s cli/tests` imports the test files without a package
    from _hermetic import use_temporary_home

MASTER = "wmk_master00_" + "m" * 43
OTHER = "wmk_abcdef1234_" + "x" * 43


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        given = self.headers.get("Authorization")
        self.server.requests.append(("GET", self.path, given))
        if url.path == "/health":
            query, token = parse_qs(url.query), next((t for t in self.server.tokens if t.split("_")[1] == parse_qs(url.query).get("token", [""])[0]), None)
            proof = {"proof": access.proof(token, f"127.0.0.1:{self.server.server_port}", query["challenge"][0])} if token and self.server.honest else {}
            return self.answer(200, {"ok": True, **proof})
        self.guarded(given, {"ok": True})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        given = self.headers.get("Authorization")
        self.server.requests.append(("POST", self.path, given))
        self.guarded(given, {"jsonrpc": "2.0", "id": body.get("id"), "result": {"content": [{"type": "text", "text": "2"}]}} if self.path == "/mcp" else body)

    def guarded(self, given, value):
        if not self.server.tokens or given in [f"Bearer {token}" for token in self.server.tokens]:
            return self.answer(200, value)
        problem = {"code": self.server.problem if given else "TOKEN_REQUIRED"}
        self.answer(401, {"jsonrpc": "2.0", "id": None, "error": {"code": -32001, "message": "no", "data": problem}} if self.path == "/mcp" else {"error": "no", **problem})


class TokenTests(unittest.TestCase):
    def setUp(self):
        self.home = use_temporary_home(self)
        os.environ.pop("WAYMARK_TOKEN", None)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.requests, self.server.tokens, self.server.honest, self.server.problem = [], [MASTER], True, "TOKEN_REVOKED"
        threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def write_master(self, mode=0o600):
        path = self.home / "access" / f"{self.server.server_port}.token"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(MASTER + "\n", "utf-8")
        path.chmod(mode)

    def sent(self):
        return [given for _, _, given in self.server.requests]

    def test_the_proof_is_the_one_the_app_makes(self):
        # tests/access_policy.test.ts has the same line.
        self.assertEqual(access.proof(OTHER, "127.0.0.1:9510", "c" * 24), "6c3d43d8d3c4ddcb25c77f841cccadc533377b33042144187bcc34e06c889d9e")

    def test_without_tokens_the_requests_are_the_old_ones(self):
        self.server.tokens = []
        self.write_master()
        self.assertEqual(Client(self.url).call("evaluate"), 2)
        self.assertEqual(self.server.requests, [("POST", "/mcp", None)])

    def test_the_command_line_the_sdk_and_the_bridge_find_the_token(self):
        self.write_master()
        self.assertEqual(Client(self.url).call("evaluate"), 2)
        with WaymarkClient(self.url) as client:
            self.assertEqual([client.call("evaluate"), client.call("evaluate")], [2, 2])
        self.assertEqual(self.sent().count(f"Bearer {MASTER}"), 3)
        out = io.StringIO()
        bridge.serve(Client(self.url, stateless=False), io.StringIO(json.dumps({"jsonrpc": "2.0", "id": 7, "method": "tools/list"}) + "\n"), out)
        self.assertEqual(json.loads(out.getvalue())["id"], 7)
        self.assertIn("result", json.loads(out.getvalue()))

    def test_another_program_on_the_port_never_sees_the_token(self):
        self.write_master()
        self.server.honest = False
        with self.assertRaises(WaymarkError) as caught:
            Client(self.url).call("evaluate")
        self.assertEqual(caught.exception.code, "TOKEN_INVALID")
        with self.assertRaises(WaymarkError):
            Client(self.url, token=OTHER).call("evaluate")
        self.assertEqual(set(self.sent()), {None})

    @unittest.skipIf(os.name == "nt", "file modes")
    def test_a_token_others_can_read_is_not_used(self):
        self.write_master(0o644)
        with self.assertRaises(WaymarkError) as caught:
            Client(self.url).call("evaluate")
        self.assertEqual((caught.exception.code, exit_code(caught.exception.code)), ("TOKEN_REQUIRED", 4))

    def test_a_token_given_by_name_is_used_and_its_end_is_told(self):
        self.server.tokens = [MASTER, OTHER]
        self.write_master()
        with patch.dict(os.environ, {"WAYMARK_TOKEN": OTHER}):
            client = Client(self.url)
            client.api("status")
        self.assertEqual(self.sent(), [None, f"Bearer {OTHER}"], "the proof first, then the token; never the master token")
        with patch.object(Handler, "guarded", lambda handler, given, value: handler.answer(401, {"error": "This access token was revoked.", "code": "TOKEN_REVOKED"})):
            with self.assertRaises(WaymarkError) as caught:
                client.api("status")
        self.assertEqual(caught.exception.code, "TOKEN_REVOKED")
        self.assertEqual(self.sent().count(f"Bearer {MASTER}"), 0)


class CommandTests(unittest.TestCase):
    def run_cli(self, *argv, answers=None):
        with patch("waymark_browser.cli.Client") as client, redirect_stdout(io.StringIO()) as out:
            client.return_value.api.side_effect = lambda path, body=None: (answers or {}).get(path, {"mode": "token", "tokens": []})
            self.assertEqual(cli.main([*argv]), 0)
        return client.return_value.api, out.getvalue()

    def test_create(self):
        made = {"token": OTHER, "id": "abcdef1234", "name": "nightly", "scopes": ["read", "act"], "profiles": ["work"], "expiresAt": "2027-01-01T00:00:00Z"}
        api, out = self.run_cli("tokens", "create", "--scopes", "read, act", "--profiles", "work", "--ttl", "7d", "--name", "nightly", answers={"tokens": made, "access": {"mode": "legacy-loopback"}})
        api.assert_any_call("tokens", {"scopes": ["read", "act"], "name": "nightly", "profiles": ["work"], "ttlSeconds": 604800})
        self.assertTrue(out.startswith(OTHER))
        self.assertIn("legacy-loopback", out)

    def test_mode_and_revoke(self):
        self.run_cli("tokens", "enable")[0].assert_called_once_with("access", {"mode": "token"})
        self.run_cli("tokens", "disable")[0].assert_called_once_with("access", {"mode": "legacy-loopback"})
        self.run_cli("tokens", "revoke", "abcdef1234")[0].assert_called_once_with("tokens/abcdef1234/revoke", {})
        self.assertIn("No tokens.", self.run_cli("tokens")[1])

    def test_mistakes_are_named_before_anything_is_sent(self):
        for argv in (["revoke"], ["list", "x"], ["enable", "--ttl", "7d"], ["create", "--ttl", "soon"], ["create", "--ttl", "0d"]):
            with self.subTest(argv), patch("waymark_browser.cli.Client") as client:
                with self.assertRaises(SystemExit):
                    cli.main(["tokens", *argv])
                client.return_value.api.assert_not_called()
        self.assertEqual(tokens_cmd.seconds("2h"), 7200)


if __name__ == "__main__":
    unittest.main()
