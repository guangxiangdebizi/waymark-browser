"""One update for every Waymark on the machine (#49): instances, earlier generations and environments in one table."""
from __future__ import annotations

import importlib.util
import json
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

from waymark_browser import routing

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))
spec = importlib.util.spec_from_file_location("update_fleet", SCRIPTS / "update_fleet.py")
fleet = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fleet)


class FakeUpgrade:
    plans: dict = {}

    def __init__(self, port, release):
        self.port = port

    def plan(self):
        found = self.plans[self.port]
        if isinstance(found, Exception):
            raise found
        return found

    def apply(self):
        found = self.plans[self.port]
        if found.get("fails"):
            raise RuntimeError("Upgrade failed and 0.31.0 is running again: The new release does not show: profile 'shop'")
        return {**found, "downSeconds": 4.2}


class Fleet(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)

    def test_managed_instances_are_the_ones_deployments_made(self):
        for port in (9525, 9560):
            (self.home / "instances" / str(port)).mkdir(parents=True)
            (self.home / "instances" / str(port) / "config.json").write_text(json.dumps({"server": {"port": port}}))
        (self.home / "instances" / "9999").mkdir()
        (self.home / "instances" / "9999" / "config.json").write_text(json.dumps({"server": {"port": 1234}}))
        (self.home / "install.json").write_text(json.dumps({"port": 9510}))
        self.assertEqual(fleet.managed_ports(self.home), [9510, 9525, 9560])

    def test_each_instance_ends_updated_waiting_or_blocked(self):
        base = {"from": "0.31.0", "to": "0.32.0", "mode": "desktop", "blockers": []}
        FakeUpgrade.plans = {
            9510: dict(base),
            9525: {**base, "blockers": [{"kind": "busy_tabs", "count": 3}, {"kind": "human_help", "count": 1}]},
            9541: RuntimeError("No ready Waymark on port 9541"),
            9560: RuntimeError("Port 9560 already runs 0.32.0 from C:/w/releases/0.32.0"),
            9571: {**base, "fails": True},
        }
        rows = [fleet.instance_row(port, Path("rel"), True, make=FakeUpgrade) for port in (9510, 9525, 9541, 9560, 9571)]
        self.assertEqual([row["state"] for row in rows], ["updated", "waiting", "blocked", "updated", "blocked"])
        self.assertIn("3 busy tabs, 1 human help", rows[1]["detail"])
        self.assertIn("0.31.0 is running again", rows[4]["detail"])
        plan = fleet.instance_row(9510, Path("rel"), False, make=FakeUpgrade)
        self.assertEqual(plan["state"], "ready")
        text = fleet.table(rows + [plan])
        self.assertIn("instance :9525  waiting", text)
        self.assertTrue(text.splitlines()[-1].startswith("2 updated, 1 ready, 1 waiting, 2 blocked"))

    def ledger(self, current, pins):
        db = routing.database(self.home)
        with closing(db), db:
            db.execute("INSERT OR REPLACE INTO current VALUES (1,?)", (current,))
            db.executemany("INSERT INTO pins VALUES (?,?)", [(f"{i:064x}", port) for i, port in enumerate(pins)])

    def test_drained_generations_are_closed_and_their_pins_pruned_busy_ones_wait(self):
        self.ledger(9600, [9510] * 20 + [9562] * 8 + [9563] * 2 + [9600])
        quits = []

        def call(port, method, path, body=None, timeout=30):
            if port == 9510:
                return 0, {}
            if path == "/api/restart":
                return 200, {"canQuit": True, "blockers": [{"kind": "schedule", "count": 1}] if port == 9562 else []}
            if path == "/api/restart/quit":
                quits.append(port)
                return 200, {"ok": True}
            if path == "/health":
                return (0, {}) if port in quits else (200, {"pid": 4242})
            return 404, {}

        plan = fleet.generation_rows(self.home, False, call=call, gone=lambda pid: True, wait=lambda check, *_: check())
        self.assertEqual([(row["target"], row["state"]) for row in plan], [("generation :9510", "ready"), ("generation :9562", "waiting"), ("generation :9563", "ready")])
        self.assertEqual(quits, [], "a plan closes nothing")
        rows = fleet.generation_rows(self.home, True, call=call, gone=lambda pid: True, wait=lambda check, *_: check())
        self.assertEqual([row["state"] for row in rows], ["updated", "waiting", "updated"])
        self.assertEqual(quits, [9563])
        self.assertIn("20 pin(s) pruned", rows[0]["detail"])
        current, pins = fleet.rollout.ports(self.home)
        self.assertEqual((current, pins), (9600, {9562: 8, 9600: 1}))

    def test_a_drained_generation_stays_while_a_client_is_registered_at_its_port(self):
        """#49: closing it was how clients came to an address where nobody answers."""
        user, self.home = self.home, self.home / ".waymark"
        self.home.mkdir()
        (user / ".cursor").mkdir()
        entry = user / ".cursor" / "mcp.json"
        entry.write_text(json.dumps({"mcpServers": {"waymark": {"url": "http://127.0.0.1:9563/mcp"}, "waymark-old": {"url": "http://127.0.0.1:9510/mcp"}}}))
        self.ledger(9600, [9510, 9563, 9563])
        quits = []

        def call(port, method, path, body=None, timeout=30):
            if port == 9510 or port in quits:
                return 0, {}
            if path == "/api/restart/quit":
                quits.append(port)
            return 200, {"canQuit": True, "blockers": [], "pid": 7}

        go = lambda apply: fleet.generation_rows(self.home, apply, call=call, gone=lambda pid: True, wait=lambda check, *_: check())
        self.assertEqual([row["state"] for row in go(False)], ["ready", "waiting"])
        gone, waits = go(True)
        self.assertEqual((gone["state"], waits["state"], quits), ("updated", "waiting", []))
        self.assertIn("cursor (waymark-old) still registered there: waymark clients repair --from 9510 --to 9600", gone["detail"])
        self.assertIn("cursor (waymark) still registered at this port", waits["detail"])
        self.assertIn("waymark clients repair --from 9563 --to 9600", waits["detail"])
        entry.write_text("{}")
        self.assertEqual([row["state"] for row in go(True)], ["updated"])
        self.assertEqual(quits, [9563])

    def test_each_generation_is_closed_once_after_its_last_blocker_also_with_a_second_upgrade_meanwhile(self):
        self.ledger(9600, [9510, 9510, 9600])
        work, quits = {9510: 2, 9600: 1}, []

        def call(port, method, path, body=None, timeout=30):
            if port in quits:
                return 0, {}
            if path == "/api/restart/quit":
                self.assertEqual((work.get(port, 0), body), (0, {"force": False}), "never with work, never by force")
                quits.append(port)
            return 200, {"canQuit": True, "pid": 7, "blockers": [{"kind": "busy_tabs", "count": work[port]}] if work.get(port) else []}

        run = lambda: [(row["target"][-4:], row["state"]) for row in fleet.generation_rows(self.home, True, call=call, gone=lambda pid: True, wait=lambda check, *_: check())]
        self.assertEqual(run(), [("9510", "waiting")])
        work[9510] = 1
        routing.promote(self.home, 9700, expected=9600)  # the next release, while the first is still draining
        self.assertEqual(routing.choose(self.home / "rollout.sqlite", "new", True), 9700)
        self.assertEqual(run(), [("9510", "waiting"), ("9600", "waiting")])
        work[9510] = 0
        self.assertEqual(run(), [("9510", "updated"), ("9600", "waiting")])
        self.assertEqual(run(), [("9600", "waiting")], "nothing is left to do for the closed one")
        work[9600] = 0
        self.assertEqual((run(), run(), quits), ([("9600", "updated")], [], [9510, 9600]))
        self.assertEqual(fleet.rollout.ports(self.home), (9700, {9700: 1}))

    def test_two_updaters_never_run_at_once(self):
        with fleet.lock(self.home), self.assertRaises(OSError):
            fleet.lock(self.home)
        fleet.lock(self.home).close()

    def test_each_environment_gets_the_release_cli(self):
        release = self.home / "release"
        (release / "cli" / "dist").mkdir(parents=True)
        (release / "package.json").write_text(json.dumps({"version": "0.32.0"}))
        (release / "cli" / "dist" / "waymark_browser-0.32.0-py3-none-any.whl").write_bytes(b"wheel")
        env = self.home / "venv"
        (env / "bin").mkdir(parents=True)
        (env / "bin" / "python").write_text("")
        installed = {"version": "0.25.0"}

        def runner(cmd, cwd):
            if "pip" in cmd:
                installed["version"] = "0.32.0"
                return ""
            return installed["version"]

        self.assertEqual(fleet.venv_row(env, release, False, runner=runner)["state"], "ready")
        done = fleet.venv_row(env, release, True, runner=runner)
        self.assertEqual((done["state"], done["detail"]), ("updated", "0.25.0 -> 0.32.0"))
        self.assertEqual(fleet.venv_row(self.home / "missing", release, True, runner=runner)["state"], "blocked")


if __name__ == "__main__":
    unittest.main()
