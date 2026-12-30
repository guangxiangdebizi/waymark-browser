"""`waymark run` and the entries that let the operating system start it (#141).

The app is a stand-in made of real processes: a small HTTP server that starts a child, as a browser starts renderers.
So locks, time boxes, crashes and what is left behind are those of the system the test runs on.
"""
import argparse
import contextlib
import io
import json
import os
import plistlib
import signal
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from waymark_browser import app, cli, instance_files, job_run, os_schedules, processes, run_files
from waymark_browser.client import http_error

POSIX = os.name != "nt"
SOURCE = str(Path(app.__file__).resolve().parents[1])

FILES = """
import json, os, pathlib, sys
here = pathlib.Path(__file__).resolve().parents[2]
print(json.dumps({"dataDir": str(here / "profile"), "instance": "0123456789abcdef", **json.loads((here / "files.json").read_text())}))
"""

# argv: the folder. behaviour.json says how the run goes: seconds until it ends, its record, and how the app closes.
SERVER = """
import http.server, json, os, pathlib, signal, socketserver, subprocess, sys, threading, time
http.server.HTTPServer.server_bind = socketserver.TCPServer.server_bind  # the name of 127.0.0.1 takes half a minute on some Macs
here = pathlib.Path(os.environ["FAKE_APP"])
how = json.loads((here / "behaviour.json").read_text())
lock = here / "profile" / "waymark-userdata.lock"
lock.write_text(json.dumps({"pid": os.getpid()}))
with open(here / "starts.txt", "a") as log: log.write(f"{os.getpid()} {os.environ['WAYMARK_RUN_ID']}\\n")
# A renderer: another program whose environment does not carry the mark.
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(300)"], env={}, stdin=subprocess.DEVNULL)
state = {"began": None, "boxed": None, "stopped": False}
def leave():
    if how.get("stuck"): return
    if not how.get("orphan"): child.kill(); child.wait()
    lock.unlink(missing_ok=True); os._exit(0)
def owner():
    sys.stdin.read(); leave()
threading.Thread(target=owner, daemon=True).start()
class Api(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def answer(self, body, code=200):
        data = json.dumps(body).encode(); self.send_response(code); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data); self.wfile.flush()
    def do_GET(self):
        if self.path == "/health": return self.answer({"ok": True})
        if self.path == "/api/schedules": return self.answer({"items": [{"id": "plan-1", "nextAt": "2027-01-01T07:40:00.000Z"}]})
        ran = time.monotonic() - state["began"]; over = state["boxed"] and ran >= state["boxed"]
        if how.get("crash") and ran > 0.3: os._exit(9)
        if ran < how.get("seconds", 0) and not over: return self.answer({"run": "r1", "status": "running"})
        if over and ran < how.get("seconds", 0): return self.answer({"run": "r1", "status": "interrupted", "code": "TIME_BOX", "more": True, "message": "The time box was over.", "pages": 3})
        return self.answer({"run": "r1", "status": "succeeded", "message": "2 rows", "pages": 2, "rows": 2, **how.get("record", {})})
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        with open(here / "posts.txt", "a") as log: log.write(self.path + " " + json.dumps(body) + "\\n")
        if self.path == "/api/jobs": return self.answer({"id": "plan-1"})
        if self.path.endswith("/run"):
            if how.get("paced"): return self.answer({"error": "site_paced.", "code": "SITE_PACED", "retryAfterMs": how["paced"]}, 409)
            if how.get("taken"): return self.answer({"run": None})
            state["began"] = time.monotonic(); state["boxed"] = body.get("minutes", 0) * 60
            return self.answer({"run": "r1"})
        if self.path == "/api/restart/quit":
            assert self.headers["X-Waymark-Local-Settings"] == "1"
            self.answer({"ok": True}); return threading.Timer(0.05, leave).start()
        self.answer({"ok": True})
http.server.ThreadingHTTPServer(("127.0.0.1", int(os.environ["WAYMARK_PORT"])), Api).serve_forever()
"""


def running(pid: int) -> bool:
    try:
        if Path("/proc/self").exists():
            return Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()[0] != "Z"
        # One that has ended keeps its number until its parent, here this test, asks for its result.
        return subprocess.run(["ps", "-o", "stat=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()[:1] not in ("", "Z")
    except OSError:
        return False


@unittest.skipUnless(POSIX, "the stand-in is a shell script")
class RunTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = self.root = Path(folder.name)
        self.app = root / "app"
        for name in ("dist/app", "node_modules/electron/dist", "profile"):
            (self.app / name).mkdir(parents=True)
        (self.app / "package.json").write_text('{"name": "waymark-browser"}')
        for name in ("launcher.js", "inprocess.js"):
            (self.app / "dist" / "app" / name).write_text("")
        (self.app / "dist" / "app" / "due.js").write_text(FILES)
        (self.app / "server.py").write_text(SERVER)
        (self.app / "node_modules" / "electron" / "path.txt").write_text("browser")
        browser = self.app / "node_modules" / "electron" / "dist" / "browser"
        browser.write_text(f'#!/bin/sh\nFAKE_APP="{self.app}" exec "{sys.executable}" "{self.app}/server.py" "$@"\n')
        browser.chmod(0o755)
        self.files(plan={"id": "plan-1", "name": "Prices", "enabled": True, "url": "https://shop.example/", "minute": 40})
        self.behave()
        self.env = {**os.environ, "WAYMARK_HOME": str(root / "home"), "DISPLAY": ":0", "WAYMARK_PYTHON": sys.executable, "PYTHONPATH": SOURCE, "NODE_IS": sys.executable}
        self.env.pop("WAYMARK_URL", None)
        for target, value in ((mock.patch.dict(os.environ, self.env, clear=True), None), (mock.patch.object(app, "tool", lambda name: sys.executable), None)):
            target.start()
            self.addCleanup(target.stop)

    def files(self, **facts) -> None:
        (self.app / "files.json").write_text(json.dumps(facts))

    def behave(self, **how) -> None:
        (self.app / "behaviour.json").write_text(json.dumps(how))

    def starts(self) -> list[list[str]]:
        file = self.app / "starts.txt"
        return [line.split() for line in file.read_text().splitlines()] if file.exists() else []

    def posts(self) -> str:
        return (self.app / "posts.txt").read_text()

    def run_job(self, *words: str) -> tuple[int, dict]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(["run", *(words or ("Prices",)), "--app-dir", str(self.app), "--json"])
        return code, json.loads(out.getvalue())

    def apart(self, *words: str) -> subprocess.Popen:
        """The runner as a process of its own, to be killed or to compete with another."""
        code = "import sys; from waymark_browser import app, cli; app.tool = lambda name: sys.executable; sys.exit(cli.main(sys.argv[1:]))"
        return subprocess.Popen([sys.executable, "-c", code, "run", *words, "--app-dir", str(self.app), "--json"], stdout=subprocess.PIPE, text=True, env=self.env)

    def until(self, what: str, check, seconds: float = 15):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if value := check():
                return value
            time.sleep(0.05)
        self.fail(f"timed out waiting for {what}")

    def receipts(self) -> list[dict]:
        return [json.loads(path.read_text()) for path in sorted((self.root / "home" / "runs").glob("*/2*.json"))]

    def nothing_left(self) -> None:
        self.assertEqual([entry for _, run in self.starts() for entry in processes.left_of(run)], [])
        self.assertEqual([pid for pid, _ in self.starts() if running(int(pid))], [])
        self.assertFalse((self.app / "profile" / "waymark-userdata.lock").exists())

    def test_a_run_ends_with_a_receipt_and_nothing_open_and_only_then_starts_the_next(self):
        after = self.root / "after.txt"
        # The next step looks for itself whether the browser of this run is still there.
        look = f"{sys.executable} -c \"import json,os,pathlib; r=json.load(open(os.environ['WAYMARK_RECEIPT'])); p=r['instance']['pid']; pathlib.Path('{after}').write_text(r['outcome']+' '+str(r['closed'])+' '+str(os.path.exists(f'/proc/{{p}}')))\""
        code, receipt = self.run_job("Prices", "--until", "30s", "--exit", "--then", look)
        self.assertEqual((code, receipt["outcome"], receipt["closed"], receipt["left"]), (0, "done", True, []))
        self.assertEqual((receipt["work"], receipt["next"]), ({"pages": 2, "rows": 2}, "2027-01-01T07:40:00.000Z"))
        self.assertEqual(after.read_text(), "done True False")
        self.nothing_left()
        self.assertEqual(self.receipts()[0]["then"]["exitCode"], 0)
        self.assertRegex(self.posts(), r'/api/schedules/plan-1/run \{"due": false, "minutes": 0\.4\d*\}')

    def test_the_time_box_ends_the_run_with_work_left(self):
        self.behave(seconds=60)
        began = time.monotonic()
        code, receipt = self.run_job("Prices", "--until", "5s")
        self.assertEqual((code, receipt["outcome"], receipt["code"], receipt["work"]["pages"]), (8, "more", "TIME_BOX", 3))
        self.assertLess(time.monotonic() - began, 12)
        self.nothing_left()

    def test_what_does_not_close_is_ended_and_other_instances_go_on(self):
        self.behave(stuck=True)
        other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], env={**self.env, "WAYMARK_RUN_ID": "somebody-else"}, start_new_session=True)
        self.addCleanup(other.wait)
        self.addCleanup(other.kill)
        with mock.patch.object(job_run, "CLOSING", 0.5):
            code, receipt = self.run_job()
        self.assertEqual((code, receipt["closed"], receipt["left"]), (0, True, []))
        self.assertEqual(len(receipt["forced"]), 2, "the server and its child")
        self.assertIsNone(other.poll())
        self.nothing_left()

    def test_a_browser_that_crashes_leaves_a_failed_receipt_and_no_child_and_no_next_step(self):
        self.behave(seconds=60, crash=True)
        code, receipt = self.run_job("Prices", "--then", f"touch {self.root}/after")
        self.assertEqual((code, receipt["outcome"], receipt["code"], receipt["closed"]), (1, "failed", "DIED", True))
        self.assertFalse((self.root / "after").exists())
        self.nothing_left()

    def test_a_runner_that_is_killed_takes_its_browser_along_and_the_next_start_writes_died(self):
        self.behave(seconds=60)
        runner = self.apart("Prices")
        self.addCleanup(runner.stdout.close)
        self.until("the run", lambda: any(receipt.get("step") == "working" for receipt in self.receipts()))
        os.kill(runner.pid, signal.SIGKILL)
        runner.wait()
        self.until("the browser to notice", lambda: not any(running(int(pid)) for pid, _ in self.starts()))
        self.assertNotIn("ended", self.receipts()[0])
        self.behave()
        code, receipt = self.run_job()
        died = self.receipts()[0]
        self.assertEqual((died["outcome"], died["code"], receipt["diedBefore"], code), ("died", "DIED", [died["run"]], 0))
        self.assertIn("while it was working", died["message"])
        self.nothing_left()

    def test_told_to_stop_it_closes_first(self):
        self.behave(seconds=60)
        runner = self.apart("Prices")
        self.until("the run", lambda: any(receipt.get("step") == "working" for receipt in self.receipts()))
        runner.terminate()
        out, _ = runner.communicate(timeout=30)
        receipt = json.loads(out)
        self.assertEqual((runner.returncode, receipt["outcome"], receipt["code"], receipt["closed"]), (8, "more", "INTERRUPTED", True))
        self.nothing_left()

    def test_two_starts_at_once_give_one_run(self):
        self.behave(seconds=2)
        both = [self.apart("Prices") for _ in range(2)]
        answers = [json.loads(runner.communicate(timeout=40)[0]) for runner in both]
        self.assertEqual(sorted(answer["outcome"] for answer in answers), ["busy", "done"])
        self.assertEqual([runner.returncode for runner in both], [0, 0])
        self.assertEqual(len(self.starts()), 1)
        self.assertEqual(self.posts().count("/run "), 1)
        self.nothing_left()

    def test_nothing_due_starts_no_browser_and_leaves_one_file_for_all_the_times_it_was_asked(self):
        self.files(plan={"id": "plan-1", "name": "Prices", "enabled": True, "url": "https://shop.example/", "minute": 40}, due=False, code="NOT_DUE", message="It is not its time.", next="2027-01-01T07:40:00.000Z")
        for _ in range(2):
            began = time.monotonic()
            code, receipt = self.run_job("plan-1", "--if-due", "--until", "50m", "--exit")
            self.assertLess(time.monotonic() - began, 2)
            self.assertEqual((code, receipt["outcome"], receipt["next"]), (0, "nothing", "2027-01-01T07:40:00.000Z"))
        self.assertEqual((self.starts(), self.receipts()), ([], []))
        self.assertEqual(len(list((self.root / "home" / "runs").glob("*/last-check.json"))), 1)

    def test_it_waits_for_memory_and_says_that_this_computer_was_the_reason(self):
        with mock.patch.object(processes, "free_mb", side_effect=[300, 300, 5000, 5000, 5000]):
            code, receipt = self.run_job("Prices", "--until", "30s", "--memory", "900")
        self.assertEqual((code, receipt["freeMb"], receipt["outcome"]), (0, 300, "done"))
        before = len(self.starts())
        with mock.patch.object(processes, "free_mb", return_value=300):
            code, receipt = self.run_job("Prices", "--until", "5s", "--memory", "900")
        self.assertEqual((code, receipt["outcome"], receipt["code"]), (8, "more", "HOST_STARVED"))
        self.assertEqual(len(self.starts()), before)

    def test_it_waits_for_a_site_before_it_starts_a_browser(self):
        plan = {"id": "plan-1", "name": "Prices", "enabled": True, "url": "https://shop.example/", "minute": 40}
        self.files(plan=plan, due=True, waitMs=60_000)
        code, receipt = self.run_job("plan-1", "--if-due", "--until", "5s")
        self.assertEqual((code, receipt["code"], self.starts()), (8, "SITE_PACED", []))
        self.files(plan=plan, due=True, waitMs=400)
        code, receipt = self.run_job("plan-1", "--if-due", "--until", "20s")
        self.assertEqual((code, receipt["outcome"]), (0, "done"))
        self.assertGreaterEqual(receipt["seconds"], 0.4)

    def test_a_waymark_that_is_open_is_used_and_stays_open(self):
        port = 0
        import socket
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        opened = subprocess.Popen([sys.executable, str(self.app / "server.py")], env={**self.env, "FAKE_APP": str(self.app), "WAYMARK_PORT": str(port), "WAYMARK_RUN_ID": "the-person"}, stdin=subprocess.PIPE)
        self.addCleanup(opened.wait)
        self.addCleanup(opened.stdin.close)
        self.until("the open app", lambda: self.starts())
        self.files(plan={"id": "plan-1", "name": "Prices", "enabled": True, "url": "https://shop.example/", "minute": 40}, running={"pid": opened.pid, "port": port})
        code, receipt = self.run_job()
        self.assertEqual((code, receipt["instance"]["reused"], receipt["closed"]), (0, True, True))
        self.assertIsNone(opened.poll())
        self.assertEqual(len(self.starts()), 1)
        self.assertNotIn("restart/quit", self.posts())

    def test_a_job_in_a_file_and_a_visit_that_has_to_wait(self):
        self.files()
        job = self.root / "lamp.json"
        job.write_text('{"url": "https://shop.example/lamp"}')
        self.behave(paced=60_000)
        code, receipt = self.run_job(str(job), "--until", "5s")
        self.assertEqual((code, receipt["code"], receipt["job"]), (8, "SITE_PACED", "lamp"))
        self.assertIn('/api/jobs {"name": "lamp", "url": "https://shop.example/lamp"}', self.posts())
        job.write_text('{"name": "nothing to do"}')
        with contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(cli.main(["run", str(job), "--app-dir", str(self.app)]), 2)
        self.assertIn('it needs "url" or "module"', said.getvalue())

    def test_the_receipt_is_written_even_when_closing_fails(self):
        with mock.patch.object(processes.RunProcesses, "left", autospec=True, side_effect=RuntimeError("the process list hangs")) as left:
            code, receipt = self.run_job()
        self.assertEqual((code, receipt["outcome"], receipt["closed"]), (1, "done", False))
        owned = left.call_args.args[0]
        self.assertIsNotNone(owned.process.returncode, "the child was reaped even though its descendants could not be listed")
        self.assertIn("the process list hangs", self.receipts()[0]["closing"])
        self.assertIn("ended", self.receipts()[0])
        self.until("the browser", lambda: not any(running(int(pid)) for pid, _ in self.starts()))


class ReplayTest(unittest.TestCase):
    """`schedules replay` (#136): src/app/replay.ts does the work; here is how its answer is asked for and shown."""

    def ask(self, *words: str) -> tuple[int, str, list]:
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "package.json").write_text('{"name": "waymark-browser"}')
            fixture = root / "mine.json"
            fixture.write_text("{}")
            answer = {"error": "Give either items or synthetic."} if "bad" in words else {"ways": [{"way": "rateAge2", "visits": 420, "meanDelayHours": 19.8, "seenWithin24h": 0.64, "usefulVisits": 0.43, "longestAgeDays": 6.6}]}
            asked = []

            def run(command, **_):
                asked.append(command)
                return subprocess.CompletedProcess(command, 0, "note\n" + json.dumps(answer), "")
            out = io.StringIO()
            with mock.patch("waymark_browser.commands.schedules_cmd.subprocess.run", run), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                code = cli.main(["schedules", "replay", "--app-dir", folder, *(["--file", str(fixture)] if "bad" in words else words)])
            return code, out.getvalue(), asked[0]

    def test_a_table_for_people_and_json_for_programs(self):
        code, said, command = self.ask("--visits", "95")
        self.assertEqual(code, 0)
        self.assertRegex(said, r"Rate x age\^2 \(used\)\s+420\s+19\.8 h\s+64%\s+43%\s+6\.6 d")
        self.assertEqual((Path(command[2]).name, command[3]), ("adaptive-replay.json", "95.0"))
        self.assertEqual(json.loads(self.ask("--json")[1])["ways"][0]["visits"], 420)
        code, said, _ = self.ask("bad")
        self.assertEqual(code, 2)
        self.assertIn("mine.json: Give either items or synthetic.", said)


class PartsTest(unittest.TestCase):
    def test_time_boxes(self):
        self.assertEqual([job_run.duration(text) for text in ("50m", "90s", "1h30m", "50")], [3000, 90, 5400, 3000])
        for text in ("", "soon", "1s", "25h", "m"):
            with self.assertRaises(SystemExit):
                job_run.duration(text)

    def test_a_run_waits_for_the_update_that_has_closed_its_waymark(self):
        """With a Waymark of its own on that data, neither the new release nor the one from before could open it."""
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(job_run, "ask_files", side_effect=AssertionError("too early")):
            root = Path(folder)
            run = object.__new__(job_run.Run)
            run.facts, run.data_lock, run.deadline = {"config": str(root / "config.json")}, run_files.Lock(root / "run.lock"), time.monotonic() + 0.3
            run.directory, run.recipe, run.args = root, None, argparse.Namespace(target="", data=None)
            run.step = lambda *_, **__: None
            try:
                with instance_files.switching(root), self.assertRaisesRegex(job_run.Ended, "waiting for an update of Waymark"):
                    run.connect()
                run.data_lock.free()
                with self.assertRaisesRegex(AssertionError, "too early"):  # it has ended: on to the next question
                    run.connect()
            finally:
                run.data_lock.free()

    def test_a_refusal_keeps_its_code_and_the_time_to_wait(self):
        error = http_error(409, b'{"error": "site_paced.", "code": "SITE_PACED", "retryAfterMs": 1500}')
        self.assertEqual((error.code, error.data["retryAfterMs"]), ("SITE_PACED", 1500))

    def test_a_job_has_one_lock_whether_it_is_named_as_a_workflow_or_as_the_schedule_it_became(self):
        self.assertEqual(run_files.job_key("price-watch", "price-watch"), run_files.job_key("price-watch", "price-watch"))
        self.assertNotEqual(run_files.job_key("Prices", "https://a.example/"), run_files.job_key("Prices", "https://b.example/"))
        self.assertRegex(run_files.job_key("每日 / 比价", "x"), r"^[\w.-]+-[0-9a-f]{8}$")

    def test_ps_finds_the_marked_processes_their_group_and_their_children(self):
        table = textwrap.dedent("""\
              10     1    10 /Applications/Electron main.js WAYMARK_RUN_ID=abc PATH=/bin
              11    10    10 /Applications/Electron Helper --type=renderer
              12    11    12 /usr/bin/tool
              20     1    20 /Applications/Electron main.js WAYMARK_RUN_ID=abcd PATH=/bin
              30     1    10 left behind in the group
        """)
        found = processes._ps("abc", 10, runner=lambda *a, **k: subprocess.CompletedProcess(a, 0, table, ""))
        self.assertEqual([entry["pid"] for entry in found], [10, 11, 12, 30])
        self.assertEqual(found[0]["command"], "/Applications/Electron main.js")

    def test_free_memory_is_a_number_here(self):
        self.assertGreater(processes.free_mb() or 0, 50)


ENTRY = {"schedule": "0a1b2c3d-1", "name": "Prices & <more>", "label": "waymark-0a1b2c3d", "minute": 7, "env": {"WAYMARK_HOME": "/home/me/50% $x"},
         "command": ["/opt/py thon/python3", "-m", "waymark_browser", "run", "0a1b2c3d-1", "--if-due", "--exit"]}


class EntriesTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.calls: list[list[str]] = []
        self.fails = False
        self.plan = {"id": "0a1b2c3d-1", "name": "Prices", "enabled": False, "minute": 7}

        def call(command):
            self.calls.append(command)
            return subprocess.CompletedProcess(command, int(self.fails), "", "no bus")
        for patch in (mock.patch.dict(os.environ, {"WAYMARK_HOME": str(self.root / "home"), "XDG_CONFIG_HOME": str(self.root / "config")}),
                      mock.patch.object(os_schedules, "_call", call), mock.patch.object(os_schedules, "system", os_schedules.Systemd),
                      mock.patch.object(job_run, "ask_files", lambda *a: {"plan": dict(self.plan)}), mock.patch.object(app, "find_app_dir", lambda *a: self.root)):
            patch.start()
            self.addCleanup(patch.stop)

    def cli(self, *words: str) -> dict:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["schedules", *words]), 0)
        return json.loads(out.getvalue())

    @unittest.skipUnless(POSIX, "systemd")
    def test_install_shows_and_removes_exactly_its_own_entries(self):
        units = self.root / "config" / "systemd" / "user"
        units.mkdir(parents=True)
        (units / "waymark-of-somebody.timer").write_text("mine")
        done = self.cli("install", "Prices", "--until", "50m")
        self.assertIn("paused", " ".join(done["notes"]))
        self.assertEqual(sorted(path.name for path in units.iterdir()), ["waymark-0a1b2c3d.service", "waymark-0a1b2c3d.timer", "waymark-of-somebody.timer"])
        timer = (units / "waymark-0a1b2c3d.timer").read_text()
        self.assertIn("OnCalendar=*-*-* *:07:00\nPersistent=true", timer)
        self.assertIn('"run" "0a1b2c3d-1" "--if-due" "--exit" "--until" "50m"', (units / "waymark-0a1b2c3d.service").read_text())
        self.assertEqual([entry["entry"] for entry in self.cli("installed")["entries"]], ["waymark-0a1b2c3d"])
        self.assertEqual(self.cli("uninstall", "--all"), {"uninstalled": ["Prices"]})
        self.assertEqual([path.name for path in units.iterdir()], ["waymark-of-somebody.timer"])
        self.assertEqual(self.cli("installed"), {"entries": []})

    @unittest.skipUnless(POSIX, "systemd")
    def test_a_schedule_moved_to_another_minute_moves_its_entry_at_the_next_look(self):
        self.cli("install", "Prices")
        self.plan["minute"] = 40
        self.calls.clear()
        os_schedules.refresh(self.plan)
        self.assertIn("*:40:00", (self.root / "config" / "systemd" / "user" / "waymark-0a1b2c3d.timer").read_text())
        self.assertIn(["systemctl", "--user", "restart", "waymark-0a1b2c3d.timer"], self.calls)
        self.calls.clear()
        os_schedules.refresh(self.plan)
        self.assertEqual(self.calls, [])

    @unittest.skipUnless(POSIX, "systemd")
    def test_a_refused_entry_is_not_half_installed(self):
        self.fails = True
        with contextlib.redirect_stderr(io.StringIO()) as said:
            self.assertEqual(cli.main(["schedules", "install", "Prices"]), 1)
        self.assertIn("no bus", said.getvalue())
        self.assertIn("Nothing was installed", said.getvalue())
        self.assertEqual(list((self.root / "config" / "systemd" / "user").iterdir()), [])
        self.assertEqual(os_schedules.entries(), {})

    def test_systemd_quotes_what_it_would_read_as_its_own(self):
        self.assertIn('Environment="WAYMARK_HOME=/home/me/50%% $$x"', os_schedules.Systemd().units(ENTRY)["waymark-0a1b2c3d.service"])

    def test_launchd(self):
        entry = plistlib.loads(plistlib.dumps(os_schedules.Launchd.plist(ENTRY)))
        self.assertEqual((entry["StartCalendarInterval"], entry["RunAtLoad"], entry["ProgramArguments"][0]), ({"Minute": 7}, True, "/opt/py thon/python3"))

    def test_task_scheduler(self):
        from xml.etree import ElementTree
        text = os_schedules.TaskScheduler.xml(ENTRY, datetime(2026, 12, 23, 18, 30, 12))
        root = ElementTree.fromstring(text.split("\n", 1)[1])
        space = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}
        said = {name: root.find(f".//t:{name}", space).text for name in ("StartBoundary", "Interval", "StartWhenAvailable", "LogonType", "MultipleInstancesPolicy", "Command", "Arguments", "Description")}
        self.assertEqual(said, {"StartBoundary": "2026-12-23T17:07:00", "Interval": "PT1H", "StartWhenAvailable": "true", "LogonType": "InteractiveToken", "MultipleInstancesPolicy": "IgnoreNew",
                                "Command": "/opt/py thon/python3", "Arguments": "-m waymark_browser run 0a1b2c3d-1 --if-due --exit", "Description": "Waymark: Prices & <more>"})


if __name__ == "__main__":
    unittest.main()
