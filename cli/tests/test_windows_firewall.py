"""Firewall rules for a new desktop release before its first start (#190): carried over, Block by default, ours only."""
from __future__ import annotations

import base64
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
sys.path.insert(0, str(SCRIPTS))


def load(name):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


fw = load("windows_firewall")
OLD = Path("C:/Users/u/.waymark/releases/0.31.0-aaaaaaaaaaaa")
NEW = Path("C:/Users/u/.waymark/releases/0.32.0-bbbbbbbbbbbb")


class FakeWindows:
    """Answers the PowerShell calls the module makes, from a list of inbound rules; records what it was asked to do."""

    def __init__(self, rules, elevated=True, answers=True):
        self.rules, self.elevated, self.answers, self.scripts = rules, elevated, answers, []

    def __call__(self, cmd, capture_output, timeout):
        script = cmd[-1]
        self.scripts.append(script)
        if not self.answers:
            return subprocess.CompletedProcess(cmd, 1, b"", b"Get-NetFirewallRule : The service cannot be started")
        if script.startswith("New-NetFirewallRule") or script.startswith("Remove-NetFirewallRule"):
            if not self.elevated:
                return subprocess.CompletedProcess(cmd, 1, b"", b"New-NetFirewallRule : Access is denied.")
            return subprocess.CompletedProcess(cmd, 0, b"", b"")
        if "-Group 'Waymark'" in script and script.startswith("$found = @(Get-NetFirewallRule"):
            found = [rule for rule in self.rules if rule.get("group") == "Waymark"]
        else:
            program = script.split("-Program '", 1)[1].split("'", 1)[0]
            found = [rule for rule in self.rules if fw.same_program(rule["program"], program)]
        return subprocess.CompletedProcess(cmd, 0, base64.b64encode(json.dumps(found).encode()), b"")


def rule(program, protocol, profile, action, group=None, name=None):
    return {"name": name or f"{protocol}-{profile}", "group": group, "action": action, "enabled": "True", "profile": profile, "protocol": protocol,
            "program": str(fw.electron_exe(program)).replace("/", "\\")}


class Firewall(unittest.TestCase):
    def test_the_decision_for_the_release_replaced_is_carried_over(self):
        windows = FakeWindows([rule(OLD, "UDP", "Public", "Block"), rule(OLD, "TCP", "Private", "Allow"), rule(OLD, "UDP", "Public", "Allow", name="dup")])
        result = fw.prepare(NEW, OLD, runner=windows, exists=lambda p: True)
        self.assertEqual(result["rules"], "created")
        self.assertEqual(result["source"], "carried over")
        self.assertEqual(result["action"], ["TCP Private: Allow", "UDP Public: Block"])
        created = next(s for s in windows.scripts if s.startswith("New-NetFirewallRule"))
        self.assertIn("-Group 'Waymark'", created)
        self.assertIn(str(fw.electron_exe(NEW)), created)
        self.assertEqual(created.count("New-NetFirewallRule"), 2, "one rule per protocol and profile, the first decision wins")

    def test_without_an_earlier_decision_inbound_is_blocked(self):
        windows = FakeWindows([])
        result = fw.prepare(NEW, OLD, runner=windows, exists=lambda p: True)
        self.assertEqual((result["rules"], result["source"]), ("created", "default"))
        self.assertEqual(result["action"], ["TCP Any: Block", "UDP Any: Block"])

    def test_a_release_that_has_rules_gets_none_added(self):
        windows = FakeWindows([rule(NEW, "TCP", "Any", "Block", group="Waymark")])
        self.assertEqual(fw.prepare(NEW, OLD, runner=windows, exists=lambda p: True)["rules"], "present")
        self.assertFalse(any(s.startswith("New-NetFirewallRule") for s in windows.scripts))

    def test_without_elevation_it_says_so_and_the_upgrade_goes_on(self):
        result = fw.prepare(NEW, OLD, runner=FakeWindows([], elevated=False), exists=lambda p: True)
        self.assertEqual(result["rules"], "not created")
        self.assertIn("not elevated", result["reason"])
        self.assertEqual(result["wouldBe"], ["TCP Any: Block", "UDP Any: Block"])
        quiet = fw.prepare(NEW, OLD, runner=FakeWindows([], answers=False), exists=lambda p: True)
        self.assertEqual(quiet["rules"], "not checked")

    def test_only_rules_of_our_group_for_removed_releases_are_removed(self):
        gone = Path("C:/Users/u/.waymark/releases/0.22.0-cccccccccccc")
        rules = [rule(gone, "TCP", "Any", "Block", group="Waymark", name="ours-gone"), rule(OLD, "TCP", "Any", "Block", group="Waymark", name="ours-kept"),
                 rule(Path("D:/wm-fix"), "UDP", "Public", "Allow", name="theirs-gone"), rule(NEW, "TCP", "Any", "Block", group="Waymark", name="new")]
        windows = FakeWindows(rules)
        result = fw.prepare(NEW, OLD, runner=windows, exists=lambda p: "0.22.0" not in p and "wm-fix" not in p)
        self.assertEqual(result["removed"], 1)
        removal = next(s for s in windows.scripts if s.startswith("Remove-NetFirewallRule"))
        self.assertIn("'ours-gone'", removal)
        self.assertNotIn("theirs-gone", removal)

    def test_udp_sockets_are_named_by_the_process_that_holds_them(self):
        rows = [{"address": "0.0.0.0", "port": 57134, "pid": 10, "image": "electron.exe", "command": '"electron.exe" dist/app/electron-main.js'},
                {"address": "0.0.0.0", "port": 50672, "pid": 11, "image": "electron.exe", "command": '"electron.exe" --type=utility --utility-sub-type=network.mojom.NetworkService'}]
        runner = lambda cmd, capture_output, timeout: subprocess.CompletedProcess(cmd, 0, base64.b64encode(json.dumps(rows).encode()), b"")
        self.assertEqual([item["process"] for item in fw.udp_listeners(runner)], ["main", "utility (network.mojom.NetworkService)"])


class StartOrder(unittest.TestCase):
    def test_the_rules_are_made_before_the_new_release_starts(self):
        up = load("upgrade_windows")
        order = []
        with tempfile.TemporaryDirectory() as temp:
            app, old = Path(temp) / "new", Path(temp) / "old"
            job = up.Upgrade(9563, app, home=Path(temp) / "home", launcher=lambda *a, **k: order.append("launch") or "breakaway")
            job.desktop, job.old = True, old.resolve()
            job.root.mkdir(parents=True)
            health = {"version": "0.32.0", "appDir": str(app.resolve()), "pid": 7}
            with patch.object(up.windows_firewall, "prepare_if_windows", side_effect=lambda new, previous: order.append(("firewall", new, previous)) or {"rules": "created"}), \
                 patch.object(up, "call", return_value=(200, health)):
                job.start(app.resolve(), Path(temp) / "config.json", "0.32.0")
        self.assertEqual(order, [("firewall", app.resolve(), old.resolve()), "launch"])
        self.assertEqual(job.firewall, {"rules": "created"})


if __name__ == "__main__":
    unittest.main()
