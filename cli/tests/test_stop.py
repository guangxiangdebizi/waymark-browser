"""`waymark stop` asks the app to close, waits, and ends it by force only after that (#119)."""
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from waymark_browser import app, stopping, windows_process  # noqa: E402

APP = r'''
import http.server, json, os, signal, socketserver, sys
http.server.HTTPServer.server_bind = socketserver.TCPServer.server_bind  # the name of 127.0.0.1 takes half a minute on some Macs
mode, log = sys.argv[1:3]
def note(text):
    with open(log, "a") as f: f.write(text + "\n")
def term(*_):
    note("SIGTERM")
    if mode != "hung": os._exit(0)
signal.signal(signal.SIGTERM, term)
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def answer(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data); self.wfile.flush()
    def do_GET(self): self.answer(200, {"ok": True, "pid": os.getpid(), "appDir": "/app"})
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        note(f"{self.path} {json.dumps(body)} {self.headers.get('X-Waymark-Local-Settings')}")
        if mode == "older": return self.answer(404, {"error": "Not found"})
        if mode == "busy" and not body["force"]: return self.answer(409, {"ok": False, "error": "Work in progress", "blockers": [{"kind": "busy_tabs", "count": 2}, {"kind": "schedule", "count": 1}]})
        self.answer(200, {"ok": True})
        if mode in ("cooperative", "busy"): note("closed"); os._exit(0)
server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
print(server.server_address[1], flush=True)
server.serve_forever()
'''


class OnAPort(unittest.TestCase):
    """`waymark stop --port N`: whatever started it, a project's own instance too (#385)."""

    def start(self, mode):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        child = subprocess.Popen([sys.executable, "-c", APP, mode, str(Path(temp.name) / "log")], stdout=subprocess.PIPE, text=True)
        port = int(child.stdout.readline())
        waiter = threading.Thread(target=child.wait)
        waiter.start()

        def end():
            if child.returncode is None:
                child.kill()
            waiter.join()
            child.stdout.close()
        self.addCleanup(end)
        return child, port

    def test_it_is_closed_and_nobody_runs_on_a_free_port(self):
        child, port = self.start("cooperative")
        self.assertEqual(stopping.stop_port(port), f"Waymark on port {port} is closed.")
        self.assertFalse(stopping.alive(child.pid))
        self.assertEqual(stopping.stop_port(port), f"No Waymark runs on port {port}.")

    def test_work_in_progress_is_named_and_only_force_ends_it(self):
        child, port = self.start("busy")
        with self.assertRaisesRegex(stopping.WaymarkError, "2 busy tabs, 1 schedule.*--force"):
            stopping.stop_port(port)
        self.assertTrue(stopping.alive(child.pid))
        self.assertIn("is closed", stopping.stop_port(port, force=True))


@unittest.skipIf(os.name == "nt", "signals; the Windows commands are checked below")
class RealProcess(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.log = Path(temp.name) / "log"
        self.log.touch()

    def start(self, mode):
        child = subprocess.Popen([sys.executable, "-c", APP, mode, str(self.log)], stdout=subprocess.PIPE, text=True, start_new_session=True)
        port = int(child.stdout.readline())
        # The CLI is not the parent of the app: something else collects its exit.
        waiter = threading.Thread(target=child.wait)
        waiter.start()

        def end():
            if child.returncode is None:
                child.kill()
            waiter.join()
            child.stdout.close()
        self.addCleanup(end)
        return child, {"pid": child.pid, "url": f"http://127.0.0.1:{port}", "app_dir": "/app", "started": time.time()}

    def test_a_cooperative_app_closes_itself_and_gets_no_signal(self):
        child, state = self.start("cooperative")
        self.assertEqual(stopping.stop_app(state), "closed")
        self.assertEqual(self.log.read_text().splitlines(), ['/api/restart/quit {"force": true} 1', "closed"])

    def test_an_older_release_without_the_quit_call_is_asked_by_the_system(self):
        child, state = self.start("older")
        self.assertEqual(stopping.stop_app(state), "closed")
        self.assertEqual(self.log.read_text().splitlines()[1:], ["SIGTERM"])

    def test_an_app_that_said_yes_and_hangs_is_ended_after_the_wait(self):
        child, state = self.start("hung")
        with patch.object(stopping, "QUIT_SECONDS", 1.0):
            began = time.monotonic()
            self.assertEqual(stopping.stop_app(state), "ended")
        self.assertGreaterEqual(time.monotonic() - began, 1.0)
        child.wait(5)
        self.assertEqual(child.returncode, -signal.SIGKILL)

    def test_another_program_that_got_the_number_is_left_alone(self):
        child, state = self.start("cooperative")
        state.update(started=time.time() - 3600, url="http://127.0.0.1:9")
        self.assertEqual(stopping.stop_app(state), "none")
        self.assertIsNone(child.returncode)
        self.assertEqual(self.log.read_text(), "")

    def test_the_start_of_a_process_is_read(self):
        self.assertAlmostEqual(stopping.started_at(self.start("cooperative")[0].pid), time.time(), delta=3)
        self.assertIsNone(stopping.started_at(99999999))


class WindowsCommands(unittest.TestCase):
    """The commands sent on Windows, with a stand-in for the programs that run them."""

    def stop(self, *, asks, closes_on, health=True, started=None):
        seen, running = [], [True]

        def run(command, **_):
            seen.append(command)
            if command[0] == "tasklist":
                return SimpleNamespace(stdout="node.exe  4711 Console" if running[0] else "INFO: No tasks are running", returncode=0)
            if command[0] == "taskkill":
                kind = "force" if "/F" in command else "close"
                if kind == "close" and closes_on != "close":
                    return SimpleNamespace(returncode=128, stdout="")
                running[0] = False
            return SimpleNamespace(returncode=0, stdout="")

        def quit_call(url):
            if asks and closes_on == "quit":
                running[0] = False
            return asks
        info = {"ok": True, "pid": 4711} if health else None
        with patch.object(stopping, "IS_WINDOWS", True), patch.object(stopping.subprocess, "run", run), \
                patch.object(stopping, "ask_to_quit", quit_call), patch.object(stopping, "QUIT_SECONDS", 0.3), patch.object(stopping, "ASK_SECONDS", 0.3), \
                patch.object(stopping.Client, "probe_health", lambda _: info), patch.object(stopping, "started_at", lambda _: started):
            outcome = stopping.stop_app({"pid": 4711, "url": "http://127.0.0.1:9590", "started": 1000.0})
        return outcome, [command for command in seen if command[0] == "taskkill"]

    def test_a_cooperative_process_exits_without_force(self):
        self.assertEqual(self.stop(asks=True, closes_on="quit"), ("closed", []))
        self.assertEqual(self.stop(asks=False, closes_on="close"), ("closed", [["taskkill", "/PID", "4711"]]))

    def test_a_hung_one_is_ended_with_its_tree_after_the_wait(self):
        self.assertEqual(self.stop(asks=True, closes_on="never"), ("ended", [["taskkill", "/PID", "4711", "/T", "/F"]]))
        self.assertEqual(self.stop(asks=False, closes_on="never", health=False)[1][-1], ["taskkill", "/PID", "4711", "/T", "/F"])

    def test_a_reused_number_is_not_killed(self):
        self.assertEqual(self.stop(asks=False, closes_on="never", health=False, started=5000.0), ("none", []))
        self.assertEqual(self.stop(asks=False, closes_on="never", health=False, started=999.0)[0], "ended")

    def test_the_start_time_comes_from_the_shared_query(self):
        import base64
        answer = base64.b64encode(json.dumps({"image": "node.exe", "started": "2026-12-23T05:48:27.5700000Z"}).encode())
        asked = []

        def runner(command, **_):
            asked.append(command)
            return SimpleNamespace(returncode=0, stdout=answer)
        with patch.object(stopping, "IS_WINDOWS", True):
            self.assertAlmostEqual(stopping.started_at(4711, runner=runner), 1798004907.57, places=2)
        self.assertEqual(asked[0][-1], windows_process.QUERY % 4711)
        self.assertIn("CreationDate", asked[0][-1])


@unittest.skipUnless(os.name == "nt", "the real tasklist")
class RealTasklist(unittest.TestCase):
    def test_a_row_beyond_ascii_is_read(self):
        """tasklist writes the code page of consoles: 0x81 for the ü of a name, and of the German "nothing found"."""
        with tempfile.TemporaryDirectory() as folder:
            program = Path(folder) / "übung.exe"
            shutil.copy(Path(os.environ["SystemRoot"]) / "System32" / "PING.EXE", program)
            child = subprocess.Popen([str(program), "-n", "30", "127.0.0.1"], stdout=subprocess.DEVNULL)
            try:
                self.assertTrue(stopping.alive(child.pid))
            finally:
                child.kill()
                child.wait()
            self.assertFalse(stopping.alive(child.pid))


class Command(unittest.TestCase):
    def test_stop_says_when_force_was_needed_and_forgets_the_process(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {"WAYMARK_HOME": home}):
            for outcome, text in (("closed", "Waymark stopped."), ("ended", "ended by force"), ("none", "No Waymark process")):
                app.state_file().write_text('{"pid": 1}')
                with patch.object(app, "stop_app", return_value=outcome) as stop_app, patch("builtins.print") as said:
                    self.assertEqual(app.stop(), 0)
                stop_app.assert_called_once_with({"pid": 1})
                self.assertIn(text, said.call_args[0][0])
                self.assertFalse(app.state_file().exists())


if __name__ == "__main__":
    unittest.main()
