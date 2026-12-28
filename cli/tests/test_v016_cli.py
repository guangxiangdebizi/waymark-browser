"""Tests for v0.16.0 CLI additions: typed read (--open, --profile, --requested-url), profiles --health, new exit codes."""
import contextlib
import io
import json
import unittest
from unittest.mock import patch

from waymark_browser import cli
from waymark_browser.client import EXIT_CODES, Client, exit_code


class V016CliTests(unittest.TestCase):
    def execute(self, *arguments):
        args = cli.build_parser().parse_args(list(arguments))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            code = cli.run(args)
        self.assertIn(code, (0, None))
        return output.getvalue()

    def test_new_error_codes_share_the_degraded_exit_code(self):
        self.assertEqual(EXIT_CODES["EGRESS_DEGRADED"], 7)
        self.assertEqual(EXIT_CODES["ENGINE_BUSY"], 7)
        self.assertEqual(exit_code("EGRESS_DEGRADED"), exit_code("CONNECTION_LOST"))

    @patch("waymark_browser.cli.Client")
    def test_read_url_profile_and_requested_url_reach_the_tool(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"text": "", "outcome": "login_wall", "evidence": {"reason": "a password field gates the page"}, "hash": "h"}
        out = self.execute("read", "--open", "https://example.test/post/1", "--profile", "crawl", "--requested-url", "https://example.test/post/1")
        tool.assert_called_with("read", {"format": "text", "url": "https://example.test/post/1", "profile": "crawl", "requestedUrl": "https://example.test/post/1"})
        self.assertIn("[outcome: login_wall: a password field gates the page]", out)

        tool.return_value = {"text": "Hello", "outcome": "content", "hash": "h"}
        out = self.execute("read", "3")
        tool.assert_called_with("read", {"page": 3, "format": "text"})
        self.assertEqual(out.strip(), "Hello")

        tool.return_value = {"text": "", "outcome": "challenge", "challengeKind": "slider", "evidence": {"reason": "challenge slider is ai_recovery_required"}}
        self.assertIn("[outcome: challenge (slider)", self.execute("read", "2"))

    def test_global_url_still_means_the_waymark_address_on_read(self):
        args = cli.build_parser().parse_args(["read", "3", "--url", "http://127.0.0.1:9590", "--open", "https://example.test/a"])
        self.assertEqual(args.url, "http://127.0.0.1:9590")
        self.assertEqual(args.open_url, "https://example.test/a")

    def test_client_read_helper_builds_the_arguments(self):
        client = Client("http://127.0.0.1:9590")
        with patch.object(Client, "call", return_value={"outcome": "content"}) as call:
            self.assertEqual(client.read(url="https://example.test/a", profile="crawl", requested_url="https://example.test/a", limit=500), {"outcome": "content"})
            call.assert_called_with("read", {"format": "text", "url": "https://example.test/a", "profile": "crawl", "requestedUrl": "https://example.test/a", "limit": 500})
            client.read(4, offset=100, if_none_match="last", format="html")
            call.assert_called_with("read", {"format": "html", "page": 4, "offset": 100, "ifNoneMatch": "last"})

    @patch("waymark_browser.cli.Client")
    def test_profiles_configure(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"configured": True}
        self.execute("profiles", "--configure", "fleet", "--proxy", "direct", "--geo", "CN")
        tool.assert_called_with("profiles", {"action": "configure", "profile": "fleet", "proxy": "direct", "geo": "CN"})

    def test_launch_mode(self):
        from pathlib import Path
        from waymark_browser.app import launch_command
        env = {"ELECTRON_RUN_AS_NODE": "1", "WAYMARK_PORT": "9876"}
        launch_command(Path("."), "node", env)
        self.assertNotIn("ELECTRON_RUN_AS_NODE", env)
        self.assertEqual(env["WAYMARK_PORT"], "9876")

    @patch("waymark_browser.cli.Client")
    def test_profiles_health(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"profiles": [{
            "profile": "fleet", "samples": 14, "successRate": 0.071, "p50CommitMs": 42, "p90CommitMs": 80,
            "byLayer": {"proxy": 3, "tls": 0, "dns": 0, "connect": 0, "http": 10, "page": 0},
            "egress": [{"egress": "http://127.0.0.1:8888", "state": "open", "retryAfter": 12000, "consecutiveEgressFailures": 3, "trips": 1}],
            "reads": {"total": 2, "byOutcome": {"content": 1, "network": 1, "challenge": 0}}
        }]}
        out = self.execute("profiles", "--health", "--profile", "fleet")
        tool.assert_called_with("profiles", {"action": "health", "profile": "fleet"})
        self.assertIn("fleet: success 7% of 14", out)
        self.assertIn("failures: proxy 3, http 10", out)
        self.assertIn("egress http://127.0.0.1:8888: open, retry in 12 s", out)
        self.assertIn("reads: content 1, network 1", out)
        raw = self.execute("--json", "profiles", "--health")
        tool.assert_called_with("profiles", {"action": "health"})
        self.assertEqual(json.loads(raw)["profiles"][0]["profile"], "fleet")

    @patch("waymark_browser.cli.Client")
    def test_type_and_fill_speed_tier_reaches_act(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"ok": True}
        self.execute("type", "3", "hello thread", "--ref", "e4", "--speed", "fast")
        tool.assert_called_with("act", {"page": 3, "kind": "type", "value": "hello thread", "ref": "e4", "speed": "fast"})
        self.execute("fill", "3", "e4=hello", "--speed", "burst-paste")
        tool.assert_called_with("act", {"page": 3, "kind": "fill", "fields": [{"ref": "e4", "value": "hello"}], "speed": "burst-paste"})


if __name__ == "__main__":
    unittest.main()
