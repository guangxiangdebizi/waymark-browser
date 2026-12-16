import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from waymark_browser import endpoints


class EndpointIsolationTests(unittest.TestCase):
    def test_invalid_targets_are_never_contacted_or_echoed(self):
        for endpoint in ("http://local:private@localhost/mcp", "http://localhost/mcp?key=private",
                         "http://localhost:70000", "http://[::1", "http://127.0.0.1/private"):
            rows, _ = endpoints.endpoint_rows("http://127.0.0.1", None, endpoint, self.fail)
            self.assertFalse(rows[0][2])
            self.assertNotIn("private", rows[0][1])

    def test_health_cannot_redirect_the_local_probe(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.path)
                self.send_response(302 if self.path == "/health" else 200)
                self.send_header("Location", "/unrelated")
                self.end_headers()

            def log_message(self, *args):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}"
                rows, _ = endpoints.endpoint_rows(url, None, url + "/mcp")
                self.assertFalse(rows[0][2])
                self.assertEqual(seen, ["/health"])
            finally:
                server.shutdown()
                thread.join()
