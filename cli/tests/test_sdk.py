import json
import os
import tempfile
import io
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from waymark_browser import WaymarkClient, bridge, callers, identity, routing
from waymark_browser.client import AnswerLostError, Client, NotRunningError, WaymarkError


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def short_reply(self, status, data):
        self.send_response(status)
        self.send_header("Content-Length", str(len(data) + 10))
        self.end_headers()
        self.wfile.write(data)
        self.close_connection = True

    def do_GET(self):
        self.short_reply(200, b"item,count\napples,1")

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.client_address, self.path, self.headers, req))
        name = req["params"]["name"]
        if name in getattr(self.server, "replies", {}):
            content_type, data = self.server.replies[name]
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if name == "lost":
            self.close_connection = True
            return
        if name in ("short", "short_error"):
            self.short_reply(200 if name == "short" else 503, b'{"id":')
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
            self.assertEqual(client.headers["X-Waymark-Session"], callers.caller().session)
            self.assertEqual(client.headers["X-Waymark-Process"], callers.caller().header)

    def test_error_does_not_repeat_or_poison_the_next_call(self):
        with WaymarkClient(self.url) as client:
            with self.assertRaises(NotRunningError):
                client.call("lost")
            with self.assertRaisesRegex(WaymarkError, "HTTP 403: denied"):
                client.call("blocked")
            self.assertEqual(client.call("evaluate"), 2)
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests], ["lost", "blocked", "evaluate"])

    def test_partial_file_is_not_returned_as_a_complete_export(self):
        with self.assertRaises(AnswerLostError) as caught:
            Client(self.url).file("recipes/runs/example?format=csv")
        self.assertEqual(caught.exception.data, {"mayHaveTakenEffect": False})

    def test_short_reply_does_not_repeat_or_poison_the_next_call(self):
        with WaymarkClient(self.url) as client:
            with self.assertRaises(AnswerLostError) as caught:
                client.call("short")
            self.assertEqual(caught.exception.code, "CONNECTION_LOST")
            self.assertEqual(caught.exception.data, {"mayHaveTakenEffect": True})
            self.assertEqual(client.call("evaluate"), 2)
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests], ["short", "evaluate"])

    def test_bridge_survives_short_success_and_error_bodies_without_replaying(self):
        names = ["short", "short_error", "evaluate"]
        lines = [json.dumps({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name}})
                 for i, name in enumerate(names)]
        out = io.StringIO()
        bridge.serve(Client(self.url), io.StringIO("\n".join(lines)), out, on_down=lambda: self.fail("unexpected restart"))
        replies = {reply["id"]: reply for reply in map(json.loads, out.getvalue().splitlines())}
        self.assertEqual(replies.keys(), {0, 1, 2})
        for id in (0, 1):
            self.assertIn("may or may not have run", replies[id]["error"]["message"])
        self.assertIn("result", replies[2])
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests], names)

    def test_bridge_answers_even_when_the_stream_ends_after_progress(self):
        sse = "text/event-stream"
        progress = b'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
        self.server.replies = {
            "progress": (sse, progress + b'data: {"id":0,"result":'),
            "empty": (sse, b": heartbeat\n\n"),
            "late": (sse, b'data: {"id":1,"result":{}}\n\n'),
            "complete": (sse, progress + b'data: {"id":3,"result":{}}\n\n'),
        }
        names = [*self.server.replies, "evaluate"]
        lines = [json.dumps({"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name}})
                 for i, name in enumerate(names)]
        out = io.StringIO()
        bridge.serve(Client(self.url), io.StringIO("\n".join(lines)), out, on_down=lambda: self.fail("unexpected restart"))
        replies = {reply.get("id"): reply for reply in map(json.loads, out.getvalue().splitlines())}
        self.assertEqual(replies.keys(), {0, 1, 2, None, 3, 4})
        self.assertEqual(replies[None]["method"], "notifications/progress")
        for id in (0, 1, 2):
            self.assertIn("may or may not have run", replies[id]["error"]["message"])
        self.assertIn("result", replies[4])
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests], names)

    def test_complete_http_body_can_still_lack_a_usable_rpc_reply(self):
        self.server.replies = {
            "json": ("application/json", b'{"id":'),
            "utf8": ("text/event-stream", b'data: "\xe4'),
            "partial": ("text/event-stream", b'data: {"id":3}\n\n'),
        }
        with WaymarkClient(self.url) as client:
            for name in self.server.replies:
                with self.subTest(name=name):
                    with self.assertRaises(AnswerLostError) as caught:
                        client.call(name)
                    self.assertEqual(caught.exception.code, "CONNECTION_LOST")
                    self.assertTrue(caught.exception.data["mayHaveTakenEffect"])
            self.assertEqual(client.call("evaluate"), 2)
        self.assertEqual([r[3]["params"]["name"] for r in self.server.requests], [*self.server.replies, "evaluate"])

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


class IdleHandler(Handler):
    """Ends an idle connection after `timeout`, and says so in advance when `announced` is set, as Node does."""
    timeout = 0.4
    announced = None

    def end_headers(self):
        if self.announced:
            self.send_header("Keep-Alive", f"timeout={self.announced}")
        super().end_headers()


class IdleConnectionTests(unittest.TestCase):
    """#177: a pause between two calls is no failure, and nothing is sent twice."""

    def serve(self, **settings):
        server = ThreadingHTTPServer(("127.0.0.1", 0), type("Idle", (IdleHandler,), settings))
        server.requests = []
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server, f"http://127.0.0.1:{server.server_port}"

    def names(self, server):
        return [item[3]["params"]["name"] for item in server.requests]

    def test_a_call_after_the_app_closed_the_idle_connection_succeeds_and_runs_once(self):
        server, url = self.serve()
        with WaymarkClient(url) as client:
            self.assertEqual(client.call("first"), 2)
            time.sleep(0.8)
            self.assertEqual(client.call("second"), 2)
            self.assertEqual(client.call("third"), 2)
        self.assertEqual(self.names(server), ["first", "second", "third"])
        first, second, third = (item[0] for item in server.requests)
        self.assertNotEqual(first, second)
        self.assertEqual(second, third, "calls in a row share a connection")

    def test_the_limit_the_app_announces_is_kept_even_before_the_connection_ends(self):
        server, url = self.serve(timeout=30, announced=1)
        with WaymarkClient(url) as client:
            client.call("first")
            time.sleep(0.6)
            client.call("second")
        self.assertEqual(self.names(server), ["first", "second"])
        self.assertNotEqual(server.requests[0][0], server.requests[1][0], "half of a very short limit is margin")

    def test_a_connection_that_breaks_after_the_request_is_not_replayed_and_is_named_for_what_it_is(self):
        server, url = self.serve()
        with WaymarkClient(url) as client:
            client.call("first")
            with self.assertRaises(AnswerLostError) as caught:
                client.call("lost")
            self.assertEqual(client.call("after"), 2)
        self.assertEqual(self.names(server), ["first", "lost", "after"])
        self.assertEqual((caught.exception.code, caught.exception.data), ("CONNECTION_LOST", {"mayHaveTakenEffect": True}))
        self.assertIn("may or may not have run", str(caught.exception))
        self.assertNotIn("not reachable", str(caught.exception))

    def test_an_end_that_comes_while_the_request_is_written_says_that_the_connection_was_idle(self):
        server, url = self.serve()
        with WaymarkClient(url) as client:
            client.call("first")
            client._last_used -= 7
            with patch("waymark_browser.sdk.closed_by_peer", return_value=False):
                time.sleep(0.8)
                with self.assertRaisesRegex(AnswerLostError, "it had been idle for 8 s and was closed meanwhile"):
                    client.call("second")
        self.assertEqual(self.names(server), ["first"])

    def test_the_bridge_starts_the_app_for_a_refused_request_but_never_repeats_a_sent_one(self):
        server, url = self.serve()
        request = {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "lost"}}
        out, started = io.StringIO(), []
        bridge.serve(Client(url), io.StringIO(json.dumps(request) + "\n"), out, on_down=lambda: started.append(1) or True)
        self.assertEqual(self.names(server), ["lost"], "it was sent twice before")
        self.assertEqual(started, [])
        self.assertIn("may or may not have run", json.loads(out.getvalue())["error"]["message"])
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            closed = f"http://127.0.0.1:{probe.getsockname()[1]}"
        bridge.serve(Client(closed), io.StringIO(json.dumps(request) + "\n"), out, on_down=lambda: started.append(1) or False)
        self.assertEqual(started, [1])


class LeaseHandler(BaseHTTPRequestHandler):
    """The two lease routes of the app (src/http/cdpLeaseApi.ts)."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.command, self.path, body, self.headers))
        status, answer = self.server.answers.pop(0)
        if status == "gone":
            self.close_connection = True
            return
        data = json.dumps(answer).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_POST = do_DELETE = answer


class LeaseTests(unittest.TestCase):
    """#106: a DevTools address for the length of a block."""
    given = (201, {"id": "L1", "cdpUrl": "http://127.0.0.1:5/secret", "taskId": "t"})

    def client(self, *answers):
        server = ThreadingHTTPServer(("127.0.0.1", 0), LeaseHandler)
        server.requests, server.answers = [], list(answers)
        threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        client = WaymarkClient(f"http://127.0.0.1:{server.server_port}", agent="report")
        self.addCleanup(client.close)
        return client, server.requests

    def test_the_lease_lasts_as_long_as_the_block(self):
        client, requests = self.client(self.given, (200, {"ended": True}))
        with client.cdp_lease(profile="a b/c", ttl=60, task="Invoices") as cdp_url:
            self.assertEqual(cdp_url, "http://127.0.0.1:5/secret")
            self.assertEqual(len(requests), 1)
        self.assertEqual([(method, path, body) for method, path, body, _ in requests], [
            ("POST", "/api/profiles/a%20b%2Fc/cdp-lease", {"ttlSeconds": 60, "task": "Invoices"}),
            ("DELETE", "/api/cdp-lease/L1", {}),
        ])
        for *_, headers in requests:
            self.assertEqual(headers["X-Waymark-Local-Settings"], "1")
            self.assertEqual(headers["X-Waymark-Agent"], "report")

    def test_an_error_in_the_block_ends_the_lease_and_stays_the_error(self):
        for last in ((200, {"ended": True}), ("gone", None)):
            client, requests = self.client(self.given, last)
            with self.assertRaisesRegex(ZeroDivisionError, "mine"):
                with client.cdp_lease():
                    raise ZeroDivisionError("mine")
            self.assertEqual([method for method, *_ in requests], ["POST", "DELETE"])

    def test_a_refusal_carries_the_code_and_what_goes_with_it(self):
        client, requests = self.client((409, {"error": "Another program holds this profile", "code": "ACTION_DENIED", "taskId": "t9"}))
        with self.assertRaises(WaymarkError) as caught:
            with client.cdp_lease(profile="work"):
                self.fail("no lease was given")
        self.assertEqual((caught.exception.code, caught.exception.data["taskId"]), ("ACTION_DENIED", "t9"))
        self.assertEqual(len(requests), 1)
