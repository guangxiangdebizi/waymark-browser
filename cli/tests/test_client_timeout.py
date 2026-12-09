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

from waymark_browser.client import Client, NotRunningError, WaymarkError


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

    def test_a_quick_reply_is_read_whole(self):
        server = serve(QuickServer)
        try:
            self.assertEqual(Client(f"http://127.0.0.1:{server.server_address[1]}", timeout=2).call("read"), {"ok": True})
        finally:
            server.shutdown()
            server.server_close()

    def test_nothing_listening_is_still_not_running(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        with self.assertRaises(NotRunningError):
            Client(f"http://127.0.0.1:{port}", timeout=2).call("read")


if __name__ == "__main__":
    unittest.main()
