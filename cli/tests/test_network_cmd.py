import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from waymark_browser.cli import build_parser
from waymark_browser.commands.network_cmd import run_network


class NetworkCommands(unittest.TestCase):
    def test_managed_own_line(self):
        client = Mock()
        args = build_parser().parse_args(["network", "assign", "reader", "--node", "none"])
        run_network(client, args, False, Mock())
        client.call.assert_called_once_with("network", {"action": "assign", "profile": "reader", "node": "none"})

    def test_explain(self):
        client = Mock()
        args = build_parser().parse_args(["--url", "http://127.0.0.1:9999", "network", "rules", "explain", "--profile", "t", "--url", "https://fixture.test"])
        self.assertEqual(args.url, "http://127.0.0.1:9999")
        run_network(client, args, False, Mock())
        client.call.assert_called_once_with("network", {"action": "rules", "op": "explain", "profile": "t", "url": "https://fixture.test"})

    def test_the_rules_in_use_are_tested_without_a_file_and_a_bad_file_is_a_sentence(self):
        client = Mock()
        run_network(client, build_parser().parse_args(["network", "rules", "test"]), False, Mock())
        client.call.assert_called_once_with("network", {"action": "rules", "op": "test"})
        with tempfile.TemporaryDirectory() as folder:
            bad = Path(folder) / "policy.json"
            for text, said in (("{bad", "must be JSON"), ("[]", "is an object")):
                bad.write_text(text, encoding="utf-8")
                with self.assertRaisesRegex(SystemExit, said):
                    run_network(client, build_parser().parse_args(["network", "rules", "set", "--file", str(bad)]), False, Mock())
            for words, said in ((["set"], "--file PATH"), (["test", "--file", str(Path(folder) / "none.json")], "cannot read")):
                with self.assertRaisesRegex(SystemExit, said):
                    run_network(client, build_parser().parse_args(["network", "rules", *words]), False, Mock())
        client.call.assert_called_once()

    def test_address_alone(self):
        client, emit = Mock(), Mock()
        client.call.return_value = {"url": "http://wm:fixture@127.0.0.1:8888", "lease": "id"}
        args = build_parser().parse_args(["network", "proxy", "--profile", "reader"])
        run_network(client, args, False, emit)
        client.call.assert_called_once_with("network", {"action": "proxy", "profile": "reader"})
        emit.assert_called_once_with(client.call.return_value["url"], False)

    @patch("waymark_browser.commands.network_cmd.time.sleep")
    def test_poll_or_detach(self, sleep):
        for flags in [[], ["--no-wait"]]:
            args = build_parser().parse_args(["network", "test", *flags])
            job = {"state": "running", "id": "a", "done": 1, "total": 848}
            client, emit = Mock(), Mock()
            client.call.side_effect = [{"job": job}, {"job": dict(job, state="complete")}, {"nodes": []}]
            self.assertEqual(run_network(client, args, False, emit), 0)
            self.assertEqual(client.call.call_count, 1 if flags else 3)
        sleep.assert_called_once()
