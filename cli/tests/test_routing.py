import io
import json
import os
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from waymark_browser import WaymarkClient, cli, routing
from waymark_browser.client import WaymarkError


class RolloutTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.ledger = self.home / ".waymark" / "rollout.sqlite"
        self.ledger.parent.mkdir()
        with closing(sqlite3.connect(self.ledger)) as db:
            db.executescript("CREATE TABLE pins(session TEXT PRIMARY KEY,port INTEGER);"
                             "CREATE TABLE current(id INTEGER PRIMARY KEY,port INTEGER);"
                             "INSERT INTO current VALUES(1,9560);")

    def route(self, command, session="old", url=None):
        args = SimpleNamespace(command=command, url=url, session=session, agent=None, window=None, app_dir=None)
        with patch.object(Path, "home", return_value=self.home), patch.dict(os.environ, {}, clear=True):
            routing.apply(args)
        return args.url

    def test_cutover(self):
        self.assertEqual(self.route("open"), "http://127.0.0.1:9560")
        self.assertEqual(self.route("status", "fresh"), "http://127.0.0.1:9560")
        with closing(sqlite3.connect(self.ledger)) as db, db:
            db.execute("UPDATE current SET port=9561")
        self.assertEqual(self.route("read"), "http://127.0.0.1:9560")
        self.assertEqual(self.route("open", "fresh"), "http://127.0.0.1:9561")
        self.assertEqual(self.route("doctor"), "http://127.0.0.1:9561")
        self.assertEqual(self.route("read", url="http://localhost:9510"), "http://localhost:9510")

    def test_sdk_and_cli_share_pins(self):
        with patch.object(Path, "home", return_value=self.home), patch.dict(os.environ, {}, clear=True):
            with WaymarkClient(session="old") as client:
                self.assertEqual(client.url, "http://127.0.0.1:9560")
            with closing(sqlite3.connect(self.ledger)) as db, db:
                db.execute("UPDATE current SET port=9561")
            self.assertEqual(self.route("read"), client.url)
            with WaymarkClient(session="fresh") as other:
                self.assertEqual(other.url, "http://127.0.0.1:9561")
            with closing(sqlite3.connect(self.ledger)) as db, db:
                db.execute("UPDATE current SET port=-1")
            with self.assertRaises(WaymarkError):
                WaymarkClient(session="third")

    def test_deployer_bootstrap_rollback_and_stale_promotion(self):
        home = self.ledger.parent
        legacy = routing.key("legacy")
        self.assertEqual(self.route("open"), "http://127.0.0.1:9560")
        routing.promote(home, 9561, [(legacy, 9510), (routing.key("old"), 9510)], expected=9560)
        self.assertEqual(self.route("read", "legacy"), "http://127.0.0.1:9510")
        self.assertEqual(self.route("read"), "http://127.0.0.1:9560")
        with self.assertRaises(RuntimeError):
            routing.promote(home, 9562, expected=9560)
        with self.assertRaises(ValueError):
            routing.promote(home, 9562, [(routing.key("fresh"), 9510), (legacy, -1)], expected=9561)
        self.assertEqual(self.route("read", "fresh"), "http://127.0.0.1:9561")
        routing.promote(home, 9560, expected=9561)
        self.assertEqual(self.route("read", "fresh"), "http://127.0.0.1:9561")
        self.assertEqual(self.route("read", "next"), "http://127.0.0.1:9560")

    def test_shared_session_cannot_split_across_promotion(self):
        with ThreadPoolExecutor(6) as pool:
            reads = [pool.submit(routing.choose, self.ledger, "shared", True) for _ in range(4)]
            switched = pool.submit(routing.promote, self.ledger.parent, 9561, expected=9560)
            reads.extend(pool.submit(routing.choose, self.ledger, "shared", True) for _ in range(8))
            switched.result()
            self.assertEqual(len({r.result() for r in reads}), 1)
        self.assertEqual(routing.choose(self.ledger, "next", True), 9561)

    def test_bad_ledger_never_falls_through_to_another_instance(self):
        with closing(sqlite3.connect(self.ledger)) as db, db:
            db.execute("UPDATE current SET port=-1")
        with self.assertRaises(SystemExit):
            self.route("open")
        with closing(sqlite3.connect(self.ledger)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM pins").fetchone(), (0,))

    def test_status_is_a_read_only_snapshot_not_a_claim(self):
        self.route("open", "existing")
        routing.promote(self.ledger.parent, 9561, expected=9560)
        before = self.ledger.read_bytes()
        with patch.object(Path, "home", return_value=self.home), patch.dict(os.environ, {}, clear=True):
            for session, target, pinned in (("existing", 9560, True), ("next", 9561, False)):
                args = cli.build_parser().parse_args(["rollout", "--json", "--session", session])
                out = io.StringIO()
                with redirect_stdout(out):
                    self.assertEqual(cli.run(args), 0)
                self.assertEqual(json.loads(out.getvalue()), {
                    "managed": True, "currentPort": 9561, "sessionPort": target,
                    "sessionPinned": pinned, "pinCounts": {"9560": 1}})
            self.assertIn("explicit-url", routing.status(SimpleNamespace(url="http://localhost:9510")).values())
            with patch.dict(os.environ, {"WAYMARK_HOME": str(self.ledger.parent)}):
                self.assertEqual(routing.status(args), {"managed": False, "reason": "custom-home"})
        self.assertEqual(self.ledger.read_bytes(), before)
        missing = self.home / "uninitialized.sqlite"
        with self.assertRaises(SystemExit):
            routing.snapshot(missing)
        self.assertFalse(missing.exists())

    def test_named_bridge_restarts_stay_with_cli_and_sdk(self):
        with patch.object(Path, "home", return_value=self.home), patch.dict(os.environ, {}, clear=True):
            parser = cli.build_parser()
            args = parser.parse_args(["mcp", "--session", "a", "--autostart"])
            routing.apply(args)
            self.assertFalse(args.autostart)
            routing.promote(self.ledger.parent, 9561, expected=9560)
            with WaymarkClient(session="a") as client:
                self.assertEqual(client.url, args.url)
            self.assertEqual(self.route("read", "a"), args.url)
            with patch.dict(os.environ, {"WAYMARK_SESSION": "a"}):
                named = parser.parse_args(["mcp"])
                routing.apply(named)
                self.assertEqual(named.url, args.url)
            anonymous = parser.parse_args(["mcp"])
            routing.apply(anonymous)
            self.assertEqual(anonymous.url, "http://127.0.0.1:9561")
            self.assertEqual(routing.snapshot(self.ledger)["pinCounts"], {"9560": 1})

    def test_restart_rollback_and_second_cutover_preserve_all_prior_pins(self):
        home = self.ledger.parent
        old = self.route("open", "old")
        routing.promote(home, 9561, expected=9560)
        intermediate = self.route("read", "middle")
        routing.promote(home, 9561, [(routing.key("late"), 9510)], expected=9560)
        self.assertFalse(routing.snapshot(self.ledger, "late")["sessionPinned"])
        routing.promote(home, 9560, expected=9561)
        self.assertEqual(self.route("open", "after-rollback"), old)
        routing.promote(home, 9562, expected=9560)
        self.assertEqual(self.route("read", "old"), old)
        self.assertEqual(self.route("read", "middle"), intermediate)
        self.assertEqual(self.route("open", "new"), "http://127.0.0.1:9562")
        self.assertEqual(routing.snapshot(self.ledger)["pinCounts"], {"9560": 2, "9561": 1, "9562": 1})

    def test_global_stop_never_targets_legacy_app_json_during_a_rollout(self):
        with patch.object(Path, "home", return_value=self.home), patch.dict(os.environ, {}, clear=True):
            parser = cli.build_parser()
            with patch.object(cli.app, "stop") as stop:
                with self.assertRaises(SystemExit):
                    cli.run(parser.parse_args(["stop", "--url", "http://localhost:9510"]))
                stop.assert_not_called()
            explicit = parser.parse_args(["start", "--port", "9511"])
            routing.apply(explicit)
            self.assertIsNone(explicit.url)
            self.assertEqual(explicit.port, 9511)
            self.assertEqual(routing.snapshot(self.ledger)["pinCounts"], {})

    def test_retired_generations_lose_their_pins_and_are_never_chosen_again(self):
        """#49: 28 pins to retired 9510 and 9562 stayed in rollout.sqlite and choose() kept returning those dead ports."""
        home = self.ledger.parent
        self.assertEqual(self.route("open", "old"), "http://127.0.0.1:9560")
        routing.promote(home, 9562, [(routing.key(f"s{i}"), 9510) for i in range(20)], expected=9560)
        self.assertEqual(routing.snapshot(self.ledger)["pinCounts"], {"9510": 20, "9560": 1})
        with self.assertRaises(RuntimeError):
            routing.retire(home, 9562)
        self.assertEqual(routing.retire(home, 9510), 20)
        self.assertEqual(routing.retire(home, 9560), 1)
        snap = routing.snapshot(self.ledger, "old")
        self.assertEqual((snap["pinCounts"], snap["retiredPorts"]), ({}, [9510, 9560]))
        self.assertEqual(self.route("open", "old"), "http://127.0.0.1:9562", "a session of a retired generation starts on the current one")
        # A pin written by an older CLI to a retired port is still no route.
        with closing(sqlite3.connect(self.ledger)) as db, db:
            db.execute("INSERT OR REPLACE INTO pins VALUES (?,?)", (routing.key("legacy"), 9510))
        self.assertEqual(self.route("read", "legacy"), "http://127.0.0.1:9562")
        self.assertEqual(routing.snapshot(self.ledger, "legacy")["sessionPort"], 9562)
        # Promoting again cleans what is left, and a port that comes back is a route again.
        routing.promote(home, 9563, expected=9562)
        self.assertNotIn("9510", routing.snapshot(self.ledger)["pinCounts"])
        routing.promote(home, 9510, expected=9563)
        self.assertNotIn(9510, routing.snapshot(self.ledger).get("retiredPorts", []))

    def test_dead_pinned_ports_of_old_ledgers_are_pruned_by_the_deployment(self):
        home = self.ledger.parent
        with closing(sqlite3.connect(self.ledger)) as db, db:
            db.executemany("INSERT INTO pins VALUES (?,?)", [(routing.key(f"p{i}"), port) for i, port in enumerate([9510] * 3 + [9561] * 2 + [9560])])
        self.assertEqual(routing.prune_dead(home, lambda port: port == 9561), {9510: 3})
        self.assertEqual(routing.snapshot(self.ledger)["pinCounts"], {"9560": 1, "9561": 2})

    def test_reject_invalid_legacy_hash_atomically(self):
        with self.assertRaises(ValueError):
            routing.promote(self.ledger.parent, 9561, [(routing.key("a"), 9560), ("x" * 64, 9560)], expected=9560)
        self.assertEqual(routing.snapshot(self.ledger)["currentPort"], 9560)
        self.assertEqual(routing.snapshot(self.ledger)["pinCounts"], {})
