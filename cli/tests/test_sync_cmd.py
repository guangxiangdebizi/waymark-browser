import io
import os
import tempfile
import unittest
from unittest.mock import Mock, patch

from waymark_browser.cli import build_parser
from waymark_browser.commands import sync_cmd

VERSIONS = [
    {"id": "aaaa1111bbbb", "computer": "DESK", "at": "2026-12-23T06:02:00.000Z", "files": 9, "bytes": 5 * 1048576, "newest": True, "here": True},
    {"id": "cccc2222dddd", "computer": "LAPTOP", "at": "2026-12-23T07:15:00.000Z", "files": 9, "bytes": 900, "newest": True},
]


class SyncCommandTests(unittest.TestCase):
    """#123: waymark sync status, enable, disable, push, pull and resolve."""

    def run_cmd(self, *argv, answer=None, typed="", headers=None, as_json=False):
        self.client, emitted = Mock(headers=headers if headers is not None else {}), []
        self.client.api.side_effect = answer if callable(answer) else lambda *_: answer
        with patch("sys.stdin", io.StringIO(typed)):
            sync_cmd.run_sync_cmd(self.client, build_parser().parse_args(["sync", *argv]), as_json, lambda value, _json: emitted.append(value))
        return emitted[0]

    def test_status_says_in_words_what_waits_and_how_to_answer(self):
        text = self.run_cmd(answer={"computer": "DESK", "places": [{"where": "/home/me/Sync"}], "profiles": [
            {"profile": "shop", "state": "conflict", "text": "two versions: choose the one to go on with", "needsPerson": True, "versions": VERSIONS},
            {"profile": "mail", "state": "in-use", "text": "in use on LAPTOP since 2026-12-23 06:02 UTC"},
            {"profile": "bank", "state": "synced", "text": "up to date"}]})
        self.assertEqual(self.client.api.call_args[0][0], "sync?refresh=1")
        for part in ("! shop", "aaaa1111", "5.0 MB", "LAPTOP", "--keep there", "resolve mail --open-anyway", "  bank", "Kept in: /home/me/Sync"):
            self.assertIn(part, text)
        self.assertIn("sync enable PROFILE --folder", self.run_cmd(answer={"profiles": [], "places": []}))

    def test_enable_asks_for_the_passphrase_and_sends_a_full_path(self):
        with tempfile.TemporaryDirectory() as folder:
            text = self.run_cmd("enable", "shop", "--folder", folder, typed="twelve chars pass\n", answer={"where": folder, "text": "up to date"})
            path, body = self.client.api.call_args[0]
            self.assertEqual((path, body), ("sync/shop/enable", {"storage": "folder", "settings": {"folder": os.path.realpath(folder)}, "passphrase": "twelve chars pass"}))
        self.assertEqual(self.client.headers["X-Waymark-Local-Settings"], "cli")
        self.assertIn("kept in sync", text)
        self.assertNotIn("twelve", text)

    def test_a_passphrase_is_never_an_argument(self):
        help_text = build_parser().format_help() + "".join(action.help or "" for action in build_parser()._subparsers._group_actions[0].choices["sync"]._actions)
        self.assertNotIn("--passphrase", help_text)
        with self.assertRaises(SystemExit), patch("sys.stderr", io.StringIO()):
            build_parser().parse_args(["sync", "enable", "shop", "--passphrase", "x"])

    def test_the_storage_in_use_is_taken_again_without_asking(self):
        self.run_cmd("enable", "mail", answer=lambda path, *_: {"places": [{"id": "p1", "where": "/s"}]} if path == "sync" else {"where": "/s", "text": "up to date"})
        self.assertEqual(self.client.api.call_args[0], ("sync/mail/enable", {"place": "p1"}))
        with self.assertRaises(SystemExit) as stop:
            self.run_cmd("enable", "mail", answer={"places": []})
        self.assertIn("--folder", str(stop.exception))

    def test_enable_without_a_profile_lists_what_the_storage_holds(self):
        text = self.run_cmd("enable", "--webdav", "https://cloud.example/dav", "--user", "me", typed="share password\ntwelve chars pass\n",
                            answer={"profiles": [{"profile": "shop", "computer": "DESK", "at": "2026-12-23T06:02:00.000Z", "synced": False, "here": False}]})
        path, body = self.client.api.call_args[0]
        self.assertEqual((path, body["secrets"], body["passphrase"]), ("sync/offered", {"password": "share password"}, "twelve chars pass"))
        self.assertIn("shop", text)
        self.run_cmd("enable", "shop", "--s3", "mine", "--access-key", "AK", "--endpoint", "https://r2.example", typed="secret\ntwelve chars pass\n", answer={"where": "x", "text": "y"})
        self.assertEqual(self.client.api.call_args[0][1]["settings"], {"bucket": "mine", "accessKeyId": "AK", "url": "https://r2.example"})
        self.assertEqual(self.client.api.call_args[0][1]["secrets"], {"secretAccessKey": "secret"})

    def test_an_agents_shell_may_look_and_send_but_not_decide(self):
        agent = {"X-Waymark-Agent": "codex", "X-Waymark-Agent-Source": "env"}
        for argv in (["enable", "shop", "--folder", "/x"], ["disable", "shop"], ["resolve", "shop", "--keep", "here"]):
            with self.assertRaises(SystemExit) as stop:
                self.run_cmd(*argv, headers=dict(agent), answer={})
            self.assertIn("for a person", str(stop.exception))
            self.client.api.assert_not_called()
        self.assertIn("Sent 2 KB", self.run_cmd("push", "shop", headers=dict(agent), answer={"text": "up to date", "sent": {"bytes": 2048, "files": 3}}))

    def test_resolve_and_disable(self):
        self.run_cmd("resolve", "shop", "--keep", "cccc2222", "--agree", answer={"text": "up to date"})
        self.assertEqual(self.client.api.call_args[0], ("sync/shop/resolve", {"keep": "cccc2222", "agree": True}))
        with self.assertRaises(SystemExit):
            self.run_cmd("resolve", "shop", answer={})
        self.assertIn("could not be told", self.run_cmd("disable", "shop", answer={"told": False}))
        with self.assertRaises(SystemExit):
            self.run_cmd("push", answer={})
        self.assertIn("newer version is here", self.run_cmd("pull", "shop", answer={"text": "up to date", "taken": True}))


if __name__ == "__main__":
    unittest.main()
