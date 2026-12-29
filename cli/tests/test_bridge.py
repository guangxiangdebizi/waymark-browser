"""`waymark mcp` between a client that speaks over pipes and the app: several calls at once, a cancellation, a restart of the app, the end."""
import itertools
import json
import queue
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from waymark_browser import bridge
from waymark_browser.client import Client


SESSIONS = itertools.count(1)


class AppHandler(BaseHTTPRequestHandler):
    """As much of the app's /mcp as the bridge meets: an answer that begins at once and ends with the call, and sessions it can forget."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        app, message = self.server.app, json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        session, params = self.headers.get("Mcp-Session-Id"), message.get("params") or {}
        app.got.append((message["method"], params.get("name") or params.get("requestId"), session))
        if message["method"] == "initialize" and not session:
            session = f"session-{next(SESSIONS)}"
            app.opened.append(params["clientInfo"]["name"])
            if app.keeps:
                app.sessions.add(session)
            return self.stream({"id": message["id"], "result": {"capabilities": {"tools": {"listChanged": True}, "logging": {}}}}, session)
        if session not in app.sessions:
            return self.whole(404, {"jsonrpc": "2.0", "id": message.get("id"), "error": {"code": -32001, "message": "Unknown MCP session; initialize again."}})
        if "id" not in message:
            if message["method"] == "notifications/cancelled":
                app.waits[params["requestId"]].set()
            return self.whole(202)
        app.ran.append(params.get("name") or message["method"])
        if params.get("name") == "slow":
            wait = app.waits.setdefault(message["id"], threading.Event())
            self.stream(None)
            wait.wait(10)
            return self.event(None if message["id"] in app.silent else {"id": message["id"], "result": {"content": []}})
        self.stream({"id": message["id"], "result": {"content": []}})

    def do_DELETE(self):
        self.server.app.got.append(("DELETE", None, self.headers.get("Mcp-Session-Id")))
        self.whole(200)

    def do_GET(self):
        self.whole(200, {"ok": True})

    def whole(self, status, body=None):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def stream(self, message, session=None):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        if session:
            self.send_header("Mcp-Session-Id", session)
        self.end_headers()
        self.close_connection = True
        self.event(message)

    def event(self, message):
        if message:
            self.wfile.write(f"event: message\ndata: {json.dumps({'jsonrpc': '2.0', **message})}\n\n".encode())
        self.wfile.flush()


class App:
    def __init__(self, port=0):
        self.got, self.ran, self.opened = [], [], []  # requests as they came, those that were not refused, and who opened sessions
        self.sessions, self.waits, self.silent, self.keeps = set(), {}, set(), True
        self.server = ThreadingHTTPServer(("127.0.0.1", port), AppHandler)
        self.server.app, self.server.daemon_threads = self, True
        self.port = self.server.server_port
        threading.Thread(target=self.server.serve_forever, args=(0.02,), daemon=True).start()

    def quit(self):
        self.server.shutdown()
        self.server.server_close()


class Pipes:
    """A client: what it says goes in line by line, what it hears is kept."""

    def __init__(self, url, on_down=None):
        self.lines, self.heard, self.news, self.gone = queue.Queue(), [], threading.Condition(), False
        self.thread = threading.Thread(target=bridge.serve, args=(Client(url, stateless=False), iter(self.lines.get, None), self, on_down), daemon=True)
        self.thread.start()

    def write(self, text):
        if self.gone:
            raise BrokenPipeError(32, "Broken pipe")
        with self.news:
            self.heard.append(json.loads(text))
            self.news.notify_all()

    def flush(self):
        pass

    def say(self, method, id=None, **params):
        self.lines.put(json.dumps({"jsonrpc": "2.0", **({} if id is None else {"id": id}), "method": method, "params": params}) + "\n")

    def call(self, id, name="quick"):
        self.say("tools/call", id, name=name, arguments={})

    def answer(self, id, seconds=5):
        found = lambda: next((item for item in self.heard if item.get("id") == id), None)
        with self.news:
            self.news.wait_for(found, seconds)
        return found()

    def open(self):
        self.say("initialize", 0, clientInfo={"name": "desk"})
        self.say("notifications/initialized")
        self.say("ping", "opened")
        assert "result" in self.answer("opened")

    def close(self):
        self.lines.put(None)
        self.thread.join(10)
        return not self.thread.is_alive()


class BridgeTests(unittest.TestCase):
    def app(self, port=0):
        app = App(port)
        self.addCleanup(app.quit)
        return app

    def client(self, app, on_down=None):
        client = Pipes(f"http://127.0.0.1:{app.port}", on_down)
        client.open()
        app.got.clear()
        app.ran.clear()
        return client

    def test_a_long_call_holds_up_neither_a_ping_nor_its_own_cancellation(self):
        app = self.app()
        app.silent.add(1)  # like the app, which answers nothing to what was cancelled
        client = self.client(app)
        client.call(1, "slow")
        client.say("ping", 2)
        self.assertIsNotNone(client.answer(2, 3), "the ping waited for the call")
        client.say("notifications/cancelled", requestId=1)
        client.call(3)
        self.assertIsNotNone(client.answer(3, 3))
        self.assertTrue(app.waits[1].wait(3), "the app was not told")
        self.assertTrue(client.close())
        self.assertIsNone(client.answer(1, 0), "a cancelled request gets no answer")

    def test_calls_reach_the_app_in_the_order_they_were_made(self):
        app = self.app()
        client = self.client(app)
        for id in range(1, 21):
            client.call(id, "slow" if id % 2 else f"quick{id}")
        for id in range(1, 21, 2):
            while id not in app.waits:
                time.sleep(0.01)
            app.waits[id].set()
        self.assertTrue(all(client.answer(id) for id in range(1, 21)))
        self.assertEqual(app.ran, ["slow" if id % 2 else f"quick{id}" for id in range(1, 21)])

    def test_after_a_restart_of_the_app_the_next_call_opens_one_new_session(self):
        app = self.app()
        client = self.client(app)
        client.call(1)
        client.answer(1)
        app.sessions.clear()
        app.ran.clear()
        for id in (2, 3, 4):
            client.call(id, "slow")
        for id in (2, 3, 4):
            while id not in app.waits:
                time.sleep(0.01)
            app.waits[id].set()
        self.assertTrue(all("result" in client.answer(id) for id in (2, 3, 4)))
        self.assertEqual(app.opened, ["desk", "desk"], "as the client introduced itself, and once")
        self.assertEqual(app.ran, ["slow"] * 3)
        self.assertIn({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"}, client.heard, "it may be another version")
        self.assertIsNone(client.answer("waymark-bridge", 0), "that answer is not for the client")

    def test_started_again_for_a_call_the_app_gets_the_call_once(self):
        app = self.app()
        client, starts = None, []

        def start():
            starts.append(self.app(app.port))
            return True

        client = self.client(app, start)
        app.quit()
        client.call(1)
        client.call(2)
        self.assertTrue(all("result" in client.answer(id, 20) for id in (1, 2)), client.heard)
        self.assertEqual(len(starts), 1)
        self.assertEqual(starts[0].ran, ["quick", "quick"])

    def test_an_app_that_forgets_every_session_gets_no_endless_repetition(self):
        app = self.app()
        client = self.client(app)
        app.sessions.clear()
        app.keeps = False
        client.call(1)
        self.assertIn("Unknown MCP session", client.answer(1)["error"]["message"])
        self.assertNotIn("{", client.answer(1)["error"]["message"], "words, not a Python dict")
        self.assertEqual(len(app.opened), 2)

    def test_the_session_ends_with_the_client_after_what_was_asked(self):
        app = self.app()
        client = self.client(app)
        client.call(1, "slow")
        client.lines.put(None)
        time.sleep(0.2)
        self.assertNotIn("DELETE", [method for method, *_ in app.got])
        app.waits[1].set()
        self.assertTrue(client.close())
        self.assertIn("result", client.answer(1, 0))
        self.assertEqual(app.got[-1], ("DELETE", None, *app.sessions))

    def test_a_client_that_went_without_a_word_is_not_waited_for(self):
        app = self.app()
        client = self.client(app)
        client.call(1, "slow")
        client.gone = True
        client.call(2)
        started = time.monotonic()
        self.assertTrue(client.close())
        self.assertLess(time.monotonic() - started, 5, "nobody hears the answer to the slow call")
        self.assertEqual(app.got[-1][0], "DELETE")

    def test_every_request_of_a_batch_is_answered_also_when_nothing_is_there(self):
        app = self.app()
        client = self.client(app)
        batch = [{"jsonrpc": "2.0", "id": id, "method": "ping"} for id in (1, 2)]
        client.lines.put(json.dumps(batch) + "\n")
        self.assertTrue(client.answer(1) and client.answer(2))
        app.quit()
        client.lines.put(json.dumps([{**item, "id": item["id"] + 2} for item in batch]) + "\n")
        for id in (3, 4):
            self.assertIn("waymark start", client.answer(id, 20)["error"]["message"])


if __name__ == "__main__":
    unittest.main()
