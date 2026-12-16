import unittest
from unittest.mock import patch

from waymark_browser import cli


CASES = [
    (["grep", "example", "--over", "content", "--page", "3", "--regex", "--context", "1"],
     "grep", {"page": 3, "pattern": "example", "over": "content", "regex": True, "context": 1}),
    (["upload", "--ref", "e3", "example.txt"], "upload", {"ref": "e3", "files": ["example.txt"]}),
    (["upload"], "upload", {"files": []}),
    (["diff", "--page", "current"], "diff", {"page": "current"}),
    (["tab-groups", "update", "--group-id", "g", "--no-collapsed"],
     "tab_groups", {"action": "update", "groupId": "g", "collapsed": False}),
    (["save-skill", "example", "Description", "--step", "Click", "--note", "Review"],
     "save_skill", {"name": "example", "description": "Description", "steps": ["Click"], "notes": ["Review"]}),
    (["list-skills", "example"], "list_skills", {"name": "example"}),
    (["mark-skill-run", "example"], "mark_skill_run", {"name": "example"}),
    (["pdf", "--page-size", "Letter", "--no-print-background"], "pdf", {"pageSize": "Letter", "printBackground": False}),
    (["windows", "create", "--site", "http://127.0.0.1:8010"],
     "windows", {"action": "create", "url": "http://127.0.0.1:8010"}),
    (["windows", "close", "--window-id", "15"], "windows", {"action": "close", "windowId": 15}),
    (["windows", "create", "--site", "file:///D:/report.html", "--allow-local-file"],
     "windows", {"action": "create", "url": "file:///D:/report.html", "allowLocalFile": True}),
    (["history", "fixture", "--limit", "8"], "history", {"query": "fixture", "limit": 8}),
    (["history", "--scope", "all"], "history", {"scope": "all"}),
    (["read", "--offset", "20", "--limit", "10"], "read", {"format": "text", "offset": 20, "limit": 10}),
]


class NeoToolTests(unittest.TestCase):
    def test_mcp_calls(self):
        for argv, tool, params in CASES:
            with self.subTest(argv=argv), patch("waymark_browser.cli.Client") as client:
                args = cli.build_parser().parse_args(argv)
                client.return_value.call.return_value = {"text": "result"}
                self.assertEqual(cli.run(args), 0)
                client.return_value.call.assert_called_once_with(tool, params)
