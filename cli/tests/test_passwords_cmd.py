"""`waymark passwords`: the settings and the list of saved sign-ins (#59)."""
from __future__ import annotations

import unittest
from unittest.mock import patch

from waymark_browser import cli


class FakeClient:
    made: list["FakeClient"] = []

    def __init__(self, *_args, **_kwargs):
        self.headers: dict = {}
        self.calls: list = []
        FakeClient.made.append(self)

    def api(self, path: str, body: dict | None = None):
        self.calls.append((path, body))
        return {"accounts": []}


def run(*words: str) -> FakeClient:
    FakeClient.made.clear()
    with patch.object(cli, "Client", FakeClient), patch("builtins.print"):
        cli.main(["passwords", *words])
    return FakeClient.made[-1]


class PasswordsTests(unittest.TestCase):
    def test_it_reads_and_changes_the_settings(self):
        self.assertEqual(run().calls, [("login-settings", None)])
        self.assertEqual(run("--approval", "ask").calls, [("login-settings", {"approval": "ask"})])
        self.assertEqual(run("--enabled", "off", "--auto-save", "on", "--approval", "auto").calls,
                         [("login-settings", {"enabled": False, "autoSave": True, "approval": "auto"})])
        with self.assertRaises(SystemExit), patch("sys.stderr"):
            run("--approval", "sometimes")

    def test_it_lists_and_removes(self):
        client = run("--list")
        self.assertEqual(client.calls, [("sign-ins", None)])
        self.assertEqual(client.headers["X-Waymark-Local-Settings"], "cli")
        self.assertEqual(run("--remove", "ab12").calls, [("sign-ins/ab12/remove", {})])

    def test_it_corrects_an_account_name(self):
        self.assertEqual(run("--rename", "ab12", "--account", "anna@shop.example").calls, [("sign-ins/ab12/rename", {"account": "anna@shop.example"})])
        with patch("builtins.input", return_value="20231234"):
            self.assertEqual(run("--rename", "ab12").calls, [("sign-ins/ab12/rename", {"account": "20231234"})])


if __name__ == "__main__":
    unittest.main()
