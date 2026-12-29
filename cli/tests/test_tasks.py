import contextlib
import io
import json
import unittest
from unittest.mock import patch

from waymark_browser import __version__, cli


class TaskCommands(unittest.TestCase):
    @patch("waymark_browser.cli.Client")
    def test_schedule_routes(self, mocked):
        api = mocked.return_value.api
        api.return_value = {"ok": True}
        self.execute("schedules", "list")
        api.assert_called_with("schedules")
        self.execute("schedules", "track", "--cohort", "group", "--metric", "views", "--take", "3")
        api.assert_called_with("tracks", {"cohort": "group", "metric": "views", "take": 3})
        self.execute("schedules", "results", "abc", "--round", "2")
        api.assert_called_with("tracks/abc?round=2")
        with self.assertRaises(SystemExit):
            self.execute("schedules", "results", "..")
        self.execute("schedules", "enable", "abc")
        api.assert_any_call("schedules/abc/enabled", {"enabled": True})
        api.assert_called_with("schedules")  # to say when it runs next
        self.execute("schedules", "review", "abc", "123", "adopt")
        api.assert_called_with("schedules/abc/review", {"run": "123", "decision": "adopt"})
        self.execute("schedules", "runs", "abc")
        api.assert_called_with("schedules/abc/runs")
        self.execute("schedules", "runs", "abc", "--run", "97f49fbe-1909-4c8c-ac04-c0d68c26813f")
        api.assert_called_with("schedules/abc/runs/97f49fbe-1909-4c8c-ac04-c0d68c26813f")
        for run in ("..", ""):
            with self.assertRaises(SystemExit):
                self.execute("schedules", "runs", "abc", "--run", run)
        with self.assertRaises(SystemExit):
            self.execute("schedules", "run", "..")

    @patch("waymark_browser.cli.Client")
    def test_schedule_run_and_recipe_receipt_commands(self, mocked):
        api = mocked.return_value.api
        api.return_value = {"run": "a1"}
        start = self.execute("schedules", "run", "abc")
        self.assertEqual(start.pop("alerts")["status"], "manual")
        self.assertEqual(start, {"run": "a1", "runKind": "schedule", "checkAfterSeconds": 60,
                                 "resultCommand": "waymark schedules runs abc --run a1"})
        api.return_value = {"run": "a1", "status": "running"}
        self.assertEqual(self.execute("schedules", "runs", "abc", "--run", "a1")["resultCommand"], start["resultCommand"])
        failed = {"run": "a1", "mode": "recipe", "recipeRun": "b1", "status": "failed", "message": "No price on this page"}
        api.return_value = failed
        self.assertEqual(self.execute("schedules", "runs", "abc", "--run", "a1"),
                         {**failed, "receiptCommand": "waymark recipes runs --run b1"})
        module = {"run": "a2", "mode": "module", "result": {"run": "b2"}}
        api.return_value = {"runs": [failed, module, {"run": "a3", "mode": "recipe", "result": {"recipeRun": "b3"}}]}
        runs = self.execute("schedules", "runs", "abc")["runs"]
        self.assertEqual(runs[0]["receiptCommand"], "waymark recipes runs --run b1")
        self.assertEqual(runs[1], module)
        self.assertEqual(runs[2]["receiptCommand"], "waymark recipes runs --run b3")
        api.return_value = {"run": None}
        self.assertEqual(self.execute("schedules", "run", "abc"), {"run": None})

    def execute(self, *arguments):
        args = cli.build_parser().parse_args(["--json", *arguments])
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(cli.run(args), 0)
        return json.loads(output.getvalue())

    @patch("waymark_browser.cli.Client")
    def test_task_list_detail_and_stop(self, mocked):
        api = mocked.return_value.api
        api.return_value = {"tasks": []}
        self.assertEqual(self.execute("tasks", "--status", "working", "--needs-look"), {"tasks": []})
        api.assert_called_once_with("tasks?status=working&needsLook=true")
        self.assertEqual(mocked.call_args.kwargs["headers"]["X-Waymark-Client"], f"cli/{__version__}")
        self.execute("task", "d40855cf")
        api.assert_called_with("tasks/d40855cf")
        self.execute("stop", "d40855cf", "--no-close-tabs")
        api.assert_called_with("tasks/d40855cf/stop", {"closeTabs": False})

    @patch("waymark_browser.cli.Client")
    def test_help_and_bulk_close(self, mocked):
        tool = mocked.return_value.call
        tool.return_value = {"status": "pending"}
        self.execute("help-request", "--kind", "approval", "--page", "8", "Review the form")
        tool.assert_called_with("request_human_help", {"kind": "approval", "reason": "Review the form", "page": 8})
        self.execute("help-request", "--id", "abc", "--timeout", "200")
        tool.assert_called_with("await_human_help", {"id": "abc", "timeoutMs": 200})
        self.execute("help-request", "--id", "abc", "--cancel")
        tool.assert_called_with("await_human_help", {"id": "abc", "cancel": True})
        with self.assertRaises(SystemExit):
            self.execute("help-request", "--cancel", "Reason without id")
        tool.return_value = {"closed": [9], "errors": []}
        self.execute("tabs", "close", "--errors", "--task", "mine", "--except-page", "8")
        tool.assert_called_with("tabs", {"action": "close", "filter": {"task": "mine", "error": True}, "exceptPage": 8})
