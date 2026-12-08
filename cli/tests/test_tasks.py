import contextlib
import io
import json
import unittest
from unittest.mock import patch

from waymark_browser import __version__, cli


class TaskCommands(unittest.TestCase):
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
        tool.return_value = {"closed": [9], "errors": []}
        self.execute("tabs", "close", "--errors", "--task", "mine", "--except-page", "8")
        tool.assert_called_with("tabs", {"action": "close", "filter": {"task": "mine", "error": True}, "exceptPage": 8})
