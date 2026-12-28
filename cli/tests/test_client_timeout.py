"""Client(timeout=...) bounds a whole call, not each socket read.

A reply that kept trickling in held a scripted reader's call (and its thread) for hours: urlopen's timeout restarts
with every byte that arrives.
"""
import json
import socket
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

from waymark_browser.client import Client, NotRunningError, WaymarkError, asked_seconds


class TricklingServer(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", "100000")
        self.end_headers()
        try:
            for _ in range(60):
                self.wfile.write(b":")
                self.wfile.flush()
                time.sleep(0.5)
        except OSError:
            pass


class QuickServer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        data = json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": {"content": [{"type": "text", "text": "{\"ok\": true}"}]}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class AnotherProgram(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"<!doctype html><title>Another program</title>")


def serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class ClientTimeoutTests(unittest.TestCase):
    def test_a_trickling_reply_ends_with_timeout_at_the_deadline(self):
        server = serve(TricklingServer)
        try:
            client = Client(f"http://127.0.0.1:{server.server_address[1]}", timeout=2)
            started = time.monotonic()
            with self.assertRaises(WaymarkError) as caught:
                client.call("read", {"page": 1})
            elapsed = time.monotonic() - started
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(caught.exception.code, "TIMEOUT")
        self.assertNotIsInstance(caught.exception, NotRunningError)
        self.assertLess(elapsed, 3.5)

    def test_a_call_that_asks_for_more_time_is_waited_for(self):
        # #220: `waymark eval --timeout 300000` was given up after the client's own 120 s.
        call = lambda name, **arguments: {"method": "tools/call", "params": {"name": name, "arguments": arguments}}
        self.assertEqual(asked_seconds(call("evaluate", timeoutMs=300_000)), 330)
        self.assertEqual(asked_seconds(call("read", readyWhen={"timeoutMs": 200_000}, readinessMs=100)), 230)
        self.assertEqual(asked_seconds(call("read", scrolls=100)), 430)
        self.assertEqual(asked_seconds(call("wait", **{"for": "time", "value": 240_000})), 270)
        self.assertEqual(asked_seconds(call("read", page=1)), 0)
        self.assertEqual(asked_seconds({"method": "initialize"}), 0)

        class Noting(Client):
            seen = []

            def _request(self, *args, **kwargs):
                self.seen.append(self.timeout)
                return 202, "", ""

        usual, short = Noting("http://127.0.0.1:1"), Noting("http://127.0.0.1:1", timeout=5)
        for client in (usual, short):
            client.post_rpc(call("batch", budgetMs=600_000))
        usual.post_rpc(call("evaluate", timeoutMs=1000))
        with patch.object(time, "time", return_value=1_800_000_000):
            future = 1_800_000_000_000 + 300_000
            self.assertEqual(asked_seconds(call("act", deadlineAt=future)), asked_seconds(call("act", deadlineMs=300_000)))
            self.assertEqual(asked_seconds(call("batch", deadlineAt=future, budgetMs=600_000)), 630)
            self.assertEqual(asked_seconds(call("act", deadlineAt=1_799_999_999_999)), 0)
            for client in (usual, short):
                client.post_rpc(call("batch", deadlineAt=future))
        self.assertEqual(Noting.seen, [630, 5, 120, 330, 5], "a shorter limit is the caller's own word")
        self.assertEqual(usual.timeout, 120)

    def test_a_quick_reply_is_read_whole(self):
        server = serve(QuickServer)
        try:
            self.assertEqual(Client(f"http://127.0.0.1:{server.server_address[1]}", timeout=2).call("read"), {"ok": True})
        finally:
            server.shutdown()
            server.server_close()

    def test_another_program_on_the_port_is_named_as_one(self):
        server = serve(AnotherProgram)
        try:
            with self.assertRaisesRegex(WaymarkError, "is not Waymark"):
                Client(f"http://127.0.0.1:{server.server_address[1]}").api("status")
        finally:
            server.shutdown()
            server.server_close()

    def test_nothing_listening_is_still_not_running(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        with self.assertRaises(NotRunningError):
            Client(f"http://127.0.0.1:{port}", timeout=2).call("read")

    def test_loopback_self_connect_or_non_http_reply_raises_not_running(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(4)
        port = listener.getsockname()[1]
        stop = threading.Event()

        def echo_server() -> None:
            listener.settimeout(0.1)
            while not stop.is_set():
                try:
                    conn, _ = listener.accept()
                except TimeoutError:
                    continue
                except OSError:
                    break
                with conn:
                    conn.settimeout(1.0)
                    try:
                        conn.recv(4096)
                    except OSError:
                        pass
                    conn.sendall(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")

        thread = threading.Thread(target=echo_server, daemon=True)
        thread.start()
        try:
            client = Client(f"http://127.0.0.1:{port}", timeout=2)
            self.assertIs(client.health(), False)
            with self.assertRaises(NotRunningError):
                client.call("read")
        finally:
            stop.set()
            listener.close()
            thread.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
