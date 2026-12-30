import unittest

from waymark_browser.cli import build_parser
from waymark_browser.commands.requests_cmd import request_body, run_requests_cmd, show_requests


class Recorder:
    def __init__(self, answer):
        self.answer, self.calls = answer, []

    def api(self, path, body=None):
        self.calls.append((path, body))
        return self.answer


class RequestsTests(unittest.TestCase):
    def body(self, *words):
        return request_body(build_parser().parse_args(["requests", *words]))

    def test_words_become_the_actions_of_the_record(self):
        self.assertEqual(self.body(), {"action": "requests"})
        self.assertEqual(self.body("--page", "3", "--refused", "--address", "/api/"), {"action": "requests", "page": 3, "refused": True, "url": "/api/"})
        self.assertEqual(self.body("--action", "abc"), {"action": "requests", "id": "abc"})
        self.assertEqual(self.body("show", "n1", "--path", "a.*.b"), {"action": "request", "id": "n1", "path": "a.*.b"})
        self.assertEqual(self.body("site", "example.com"), {"action": "site", "url": "example.com"})
        self.assertEqual(self.body("keep", "*.example.com", "--profile", "anon", "--days", "0", "--types", "json, html"),
                         {"action": "keep", "url": "*.example.com", "profile": "anon", "days": 0, "types": ["json", "html"]})
        self.assertEqual(self.body("keep", "--profile", "anon", "--reads", "off"), {"action": "keep", "profile": "anon", "reads": False})
        self.assertEqual(self.body("export", "--visit", "v"), {"action": "har", "visit": "v"})
        with self.assertRaises(SystemExit):
            self.body("show")

    def test_the_address_of_waymark_is_still_url(self):
        args = build_parser().parse_args(["requests", "--url", "http://127.0.0.1:9590"])
        self.assertEqual((args.url, request_body(args)), ("http://127.0.0.1:9590", {"action": "requests"}))

    def test_the_list_says_what_was_refused_and_how_to_go_on(self):
        found = {"total": 1, "refused": 1, "answersNotKept": 2, "requests": [
            {"id": "n1", "at": "2026-12-24T10:15:30.123Z", "type": "Fetch", "method": "POST", "url": "https://a.test/x", "status": 403, "sent": 12, "kept": 34}]}
        text = show_requests(found)
        for part in ["1 requests, 1 refused, 2 answers not kept", "10:15:30.123  403", "sent 12 B kept 34 B", "n1"]:
            self.assertIn(part, text)
        client, said = Recorder({"file": "x.har", "requests": 4}), []
        run_requests_cmd(client, build_parser().parse_args(["requests", "export"]), False, lambda value, as_json: said.append(value))
        self.assertEqual((client.calls, said), ([("requests", {"action": "har"})], ["4 requests written to x.har"]))

    def test_an_agent_reads_that_there_is_more_and_why(self):
        hidden = {"requests": 7, "why": "They are not of your own tabs."}
        self.assertEqual(show_requests({"total": 0, "refused": 0, "hidden": hidden, "requests": []}), "0 requests, 0 refused\n7 more are not shown. They are not of your own tabs.")
        client, said = Recorder({"file": "x.har", "requests": 4, "hidden": hidden}), []
        run_requests_cmd(client, build_parser().parse_args(["requests", "export"]), False, lambda value, as_json: said.append(value))
        self.assertEqual(said, ["4 requests written to x.har\n7 more are not shown. They are not of your own tabs."])


if __name__ == "__main__":
    unittest.main()
