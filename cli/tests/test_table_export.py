import unittest
from types import SimpleNamespace
from unittest.mock import patch

from waymark_browser import cli
from waymark_browser.commands.schedules_cmd import schedules


class Recorder:
    def __init__(self):
        self.calls = []

    def call(self, tool, arguments=None):
        self.calls.append((tool, arguments))
        return {"path": "/downloads/x.xlsx"}

    def api(self, path, body=None):
        self.calls.append((path, body))
        return {}


class TableExportTests(unittest.TestCase):
    def test_runs_with_a_format_are_saved_by_the_app(self):
        client = Recorder()
        args = SimpleNamespace(operation="runs", id="ab-1", run=None, format="xlsx")
        self.assertEqual(schedules(client, args), {"path": "/downloads/x.xlsx"})
        args.run = "cd-2"
        schedules(client, args)
        args.format = None
        schedules(client, args)
        self.assertEqual(client.calls, [("schedules", {"action": "runs", "id": "ab-1", "format": "xlsx"}),
                                        ("schedules", {"action": "run_result", "id": "ab-1", "run": "cd-2", "format": "xlsx"}),
                                        ("schedules/ab-1/runs/cd-2", None)])
        args.run, args.format = "../x", "csv"
        with self.assertRaises(SystemExit):
            schedules(client, args)

    def test_stats_takes_a_format(self):
        client = Recorder()
        with patch.object(cli, "Client", return_value=client), patch("builtins.print"):
            cli.main(["--url", "http://127.0.0.1:1", "stats", "--days", "3", "--of", "codex", "--format", "md"])
        self.assertEqual(client.calls, [("stats", {"days": 3, "format": "md", "agent": "codex"})])


if __name__ == "__main__":
    unittest.main()
