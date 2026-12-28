"""Tests for v0.15.0 CLI subcommands: cookies sources/from-browser, plugin, and traces."""
import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from waymark_browser import cli


class V015CliTests(unittest.TestCase):
    def execute(self, *arguments):
        args = cli.build_parser().parse_args(list(arguments))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = cli.run(args)
        self.assertEqual(code, 0)
        return output.getvalue()

    @patch("waymark_browser.cli.Client")
    def test_cookies_sources_and_from_browser(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"sources": [{"browser": "chrome", "profile": "Default", "channel": "sqlite", "encryption": "v10", "locked": False}]}
        out = self.execute("cookies", "sources")
        self.assertIn("chrome [Default]", out)
        tool.assert_called_with("cookies", {"action": "sources"})

        tool.return_value = {"imported": 3, "domains": ["x.com"], "v20Skipped": 1, "warnings": []}
        out = self.execute("cookies", "import", "--from-browser", "chrome", "--domain", "x.com", "--no-include-sso", "--allow-anonymous-import")
        self.assertIn("Imported 3 cookies", out)
        self.assertIn("App-Bound", out)
        tool.assert_called_with("cookies", {
            "action": "import", "domains": ["x.com"], "fromBrowser": "chrome",
            "includeSso": False, "allowAnonymousImport": True
        })

        tool.return_value = {"from": "browser", "browser": "chrome", "sourceProfile": "Default", "bookmarks": {"added": 2, "known": 1, "left": 0, "folder": "Google Chrome"}, "history": {"skipped": "the source browser has none"},
                             "storage": {"origins": [{"origin": "https://x.com", "keys": 4, "databases": [{"name": "auth", "records": 9, "left": {"a key": 1}}], "session": {"keys": 1, "page": 12}}], "skipped": [{"domain": "y.com", "reason": "none"}]}}
        out = self.execute("cookies", "import", "--from-browser", "chrome", "--domain", "x.com", "--parts", "storage, bookmarks,history")
        tool.assert_called_with("cookies", {"action": "import", "domains": ["x.com"], "fromBrowser": "chrome", "parts": ["storage", "bookmarks", "history"]})
        for said in ("From chrome [Default]:", "Copied 4 localStorage item(s) for https://x.com", "IndexedDB auth: 9 record(s), 1 left out (a key)", "are in page 12", "No site storage for y.com: none", "Bookmarks: 2 new, 1 there already", "No history: the source browser has none"):
            self.assertIn(said, out)

    @patch("waymark_browser.cli.Client")
    def test_plugin_and_traces_commands(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"plugins": [{"id": "account-health-probe", "version": "1.0.0", "description": "health check"}]}
        out = self.execute("plugin", "list")
        self.assertIn("account-health-probe", out)
        tool.assert_called_with("plugins", {"action": "list"})

        tool.return_value = {"ok": True, "id": "account-health-probe", "dryRun": True, "traces": []}
        raw = self.execute("--json", "plugin", "run", "account-health-probe", "--dry-run")
        self.assertTrue(json.loads(raw)["dryRun"])
        tool.assert_called_with("plugins", {"action": "run", "name": "account-health-probe", "dryRun": True})

        tool.return_value = {"format": "dpo", "count": 1, "lines": ['{"prompt":"p"}']}
        with tempfile.TemporaryDirectory() as tmp:
            out_file = os.path.join(tmp, "dpo.jsonl")
            msg = self.execute("traces", "export", "--format", "dpo", "--days", "7", "--only-success", "-o", out_file)
            self.assertIn("Exported 1 DPO records", msg)
            self.assertTrue(os.path.exists(out_file))
        tool.assert_called_with("traces", {"action": "export", "format": "dpo", "days": 7, "onlySuccess": True})
