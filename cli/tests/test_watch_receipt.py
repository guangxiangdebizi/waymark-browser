import io
import json
import unittest
from unittest.mock import Mock, call, patch

from waymark_browser.cli import build_parser, run
from waymark_browser.client import WaymarkError
from waymark_browser.commands.recipes_cmd import recipes
from waymark_browser.commands.schedules_cmd import schedules


PRICE = {"id": "a1", "name": "Prices", "enabled": True, "interval": {"every": 6, "unit": "hours"},
         "timezone": "Asia/Shanghai", "nextAt": "2026-12-27T01:00:00Z",
         "recipe": {"id": "watch.prices", "inputs": {"when": "cheaper", "percent": 5, "links": "private link"}},
         "recipeSaid": {"tell": True}}


RUNNING = {"run": "c1", "recipe": {"id": "watch.prices", "version": "1.0.0"}, "status": "running", "profile": "default", "phases": [{"name": "read", "title": "Read each page", "effect": "read", "status": "running"}]}


class WatchReceipts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.parser = build_parser()

    def schedule(self, client, as_json=True):
        args = self.parser.parse_args(["recipes", "schedule", "watch.prices", "--input", "when=cheaper",
                                       "--input", "links=private link", "--input", "percent=5", "--every", "6h"])
        return recipes(client, args, as_json)

    def schedules(self, client, *args):
        return schedules(client, self.parser.parse_args(["schedules", *args]))

    def test_price_rule_and_channels_are_the_same_on_creation_list_and_restore(self):
        found = {"items": [PRICE]}
        channels = {"events": [], "channels": [{"name": "Price chat", "url": "private destination", "last": {"error": "private diagnostic"}}]}
        client = Mock()
        client.api.side_effect = [{"id": "a1"}, found, channels] * 3 + [found, channels, {"id": "a1", "restored": True}, found, channels]
        text = self.schedule(client, False)
        created = self.schedule(client)
        with patch("sys.stdin", io.StringIO(json.dumps({"recipe": PRICE["recipe"]}))):
            raw = self.schedules(client, "create", "--file", "-")
        listed = self.schedules(client, "list")["items"][0]
        restored = self.schedules(client, "restore", "a1")
        for result in (created, raw, listed, restored):
            self.assertTrue(result["tell"])
            self.assertEqual(result["alerts"]["status"], "configured")
            self.assertEqual(result["alerts"]["channels"], ["Price chat"])
            self.assertEqual(result["rule"], "price drops of at least 5% only")
            self.assertIn(result["rule"], text)
            self.assertIn(result["alerts"]["message"], text)
        self.assertTrue(restored["restored"])
        self.assertEqual(created["schedule"]["timezone"], "Asia/Shanghai")
        self.assertIn("every 6 hours (Asia/Shanghai)", text)
        self.assertNotIn("private", text + str(created) + str(restored) + str(raw))

    def recipes(self, client, as_json, *args):
        """The answer, and what the command said on the way."""
        with patch("sys.stderr", io.StringIO()) as said, patch("time.sleep"):
            return recipes(client, self.parser.parse_args(["recipes", *args]), as_json), said.getvalue()

    def test_what_is_watched_is_named_where_the_name_does_not_say_it(self):
        about = [f"shop.example/{n}" for n in range(7)]
        client = Mock()
        client.api.side_effect = [{"id": "a1"}, {"items": [{**PRICE, "recipeSaid": {"tell": False, "about": about}}]}] * 2
        self.assertIn("  Of: shop.example/0, shop.example/1, shop.example/2, shop.example/3, shop.example/4 and 2 more\n", self.schedule(client, False))
        self.assertEqual(self.schedule(client)["about"], about)
        client.api.side_effect = [{"id": "a1"}, {"items": [{**PRICE, "name": "Prices: Kettle", "recipeSaid": {"tell": False, "about": ["Kettle"]}}]}]
        self.assertNotIn("Of:", self.schedule(client, False))

    def test_a_rule_that_nobody_filled_in_is_said_as_well(self):
        """The person asked for "far better than usual" and is told how much that is. One page per list is no rule."""
        accounts = {**PRICE, "recipe": {"id": "watch.accounts", "inputs": {"links": "private link"}},
                    "recipeSaid": {"tell": False, "set": [{"key": "links", "name": "Links", "value": "private link"}, {"key": "times", "name": "Times", "value": "3"}, {"key": "pages", "name": "Pages", "value": "1"}]}}
        client = Mock()
        client.api.side_effect = [{"id": "a1"}, {"items": [accounts]}] * 2
        self.assertIn("\n  Watch for 3 times the usual count\n", self.schedule(client, False))
        created = self.schedule(client)
        self.assertEqual(created["rule"], "3 times the usual count")
        self.assertNotIn("private", str(created))
        words = {**PRICE, "recipe": {"id": "watch.words", "inputs": {"words": "rail"}}, "recipeSaid": {"tell": False, "set": [{"key": "sites", "name": "Where", "value": "a.example\nb.example"}]}}
        client.api.side_effect = [{"items": [words]}]
        self.assertEqual(self.schedules(client, "list")["items"][0]["rule"], "words rail · sites a.example, b.example")

    def test_a_schedule_of_any_other_recipe_says_what_was_filled_in(self):
        plan = {**PRICE, "name": "Daily video", "recipe": {"id": "studio.publish-video", "inputs": {}},
                "recipeSaid": {"about": [], "set": [{"key": "title", "name": "标题", "value": "Three days\nin the rain"}, {"key": "text", "name": "正文", "value": "x" * 200}, {"key": "password", "name": "密码"}]}}
        client = Mock()
        client.api.side_effect = [{"id": "a1"}, {"items": [plan]}] * 2
        text = self.schedule(client, False)
        self.assertIn("\n  标题: Three days in the rain\n  正文: " + "x" * 119 + "…\n  密码: set, not shown\n", text)
        self.assertEqual(self.schedule(client)["set"], plan["recipeSaid"]["set"])

    def test_a_schedule_names_the_command_for_its_first_reading_and_then_the_one_for_what_it_found(self):
        client = Mock()
        read = {**PRICE, "id": "a2", "last": {"status": "failed", "message": "None of the pages could be read. First reason: The page is gone."}}
        client.api.side_effect = [{"items": [PRICE, read]}, {"channels": []}]
        first, second = self.schedules(client, "list")["items"]
        self.assertEqual((first["firstRunCommand"], first.get("resultCommand")), ("waymark schedules run a1", None))
        self.assertEqual((second["resultCommand"], second.get("firstRunCommand")), ("waymark schedules runs a2", None))
        for op in ("restore", "enable"):
            client.api.side_effect = [{"id": "a2", "done": True}, {"items": [read]}, {"channels": []}]
            back = self.schedules(client, op, "a2")
            self.assertTrue(back["done"])
            self.assertEqual((back["resultCommand"], back["alerts"]["status"], back["schedule"]["nextAt"]), ("waymark schedules runs a2", "unconfigured", PRICE["nextAt"]))

    def test_a_run_that_goes_on_says_when_and_where_to_look(self):
        client = Mock()
        client.api.return_value = RUNNING
        for args in (["run", "watch.prices", "--no-wait"], ["runs", "--run", "c1"]):
            text, _ = self.recipes(client, False, *args)
            self.assertIn("\nIt goes on in Waymark. Look again in a minute: waymark recipes runs --run c1", text)
            answer, _ = self.recipes(client, True, *args)
            self.assertEqual([answer[key] for key in ("runKind", "checkAfterSeconds", "resultCommand")], ["recipe", 60, "waymark recipes runs --run c1"])
        # The shell of an agent ends a command after some minutes. What it heard first is all it then has.
        client.api.side_effect = [RUNNING, {**RUNNING, "status": "succeeded"}]
        text, said = self.recipes(client, False, "run", "watch.prices")
        self.assertEqual(said.splitlines()[0], "… started. It goes on without this command: waymark recipes runs --run c1")
        self.assertNotIn("Look again", text)

    def test_a_run_that_did_not_do_its_work_is_no_success_for_a_script(self):
        for status, code in (("succeeded", 0), ("gated", 0), ("running", 0), ("failed", 1), ("stopped", 1), ("interrupted", 1), ("needs_look", 1)):
            for command in (["run", "watch.prices", "--no-wait"], ["runs", "--run", "c1"]):
                receipt = {**RUNNING, "status": status}
                with self.subTest(status=status, command=command), patch("waymark_browser.cli.Client") as client, patch("builtins.print"):
                    client.return_value.api.return_value = receipt
                    self.assertEqual(run(self.parser.parse_args(["--url", "http://127.0.0.1:1", "recipes", *command])), code if command[0] == "run" else 0)

    def test_a_schedule_that_read_nothing_gives_the_reason_and_the_receipt(self):
        why = "failed: None of the pages could be read. First reason: The page is gone, or the link is wrong. The receipt says why, page by page."
        client = Mock()
        client.api.return_value = {"status": "failed", "run": "b1", "mode": "recipe", "code": "NOTHING_READ", "message": why, "recipeRun": "c1"}
        answer = self.schedules(client, "runs", "a1", "--run", "b1")
        self.assertIn("The page is gone, or the link is wrong", answer["message"])
        self.assertEqual(answer["receiptCommand"], "waymark recipes runs --run c1")

    def test_nothing_new_says_since_when_and_where_all_of_it_is(self):
        seen = "2026-12-26T22:00:00.000Z"
        done = {**RUNNING, "status": "succeeded", "report": {"summary": "Nothing new about “rail”.", "hits": [], "comparedWith": seen, "blocks": []}}
        for recipe, kind in (("watch.words", "words"), ("watch.accounts", "accounts"), ("watch.prices", "prices"), ("watch.pages", "pages")):
            client = Mock()
            client.api.return_value = {**done, "recipe": {"id": recipe, "version": "1.0.0"}}
            text, _ = self.recipes(client, False, "run", recipe)
            self.assertRegex(text, rf"\nCompared with the reading of 2026-12-2\d \d\d:00\. All readings: waymark recipes data --kind {kind}\n")
            answer, _ = self.recipes(client, True, "run", recipe)
            self.assertEqual((answer["comparedWith"], answer["dataCommand"]), (seen, f"waymark recipes data --kind {kind}"))
        # With something new, or at a first look, there is nothing to add.
        for report in ({**done["report"], "hits": [{"title": "New line opens"}]}, {"summary": "First look.", "hits": []}):
            client.api.return_value = {**done, "report": report}
            self.assertNotIn("Compared with", self.recipes(client, False, "runs", "--run", "c1")[0])
            self.assertNotIn("dataCommand", self.recipes(client, True, "runs", "--run", "c1")[0])

    def test_default_disabled_paused_and_unknown_preferences_do_not_read_channels(self):
        client = Mock()
        client.api.return_value = {"items": [
            {**PRICE, "recipe": {"id": "watch.hot-lists"}, "recipeSaid": {"tell": False}},
            {**PRICE, "recipeSaid": {"tell": False}}, {**PRICE, "enabled": False}, {**PRICE, "recipeSaid": {}},
            {"id": "a2", "name": "Plain task"}]}
        items = self.schedules(client, "list")["items"]
        self.assertEqual([item["alerts"]["status"] for item in items[:4]], ["disabled", "disabled", "paused", "unknown"])
        self.assertEqual(items[-1], {"id": "a2", "name": "Plain task"})
        client.api.assert_called_once_with("schedules")

    def test_lookup_failure_is_distinct_from_no_destinations_and_only_checked_once(self):
        for settings, status in (({"channels": []}, "unconfigured"), (WaymarkError("private", "ACCESS_DENIED"), "denied"),
                                 (WaymarkError("private", "TIMEOUT"), "unknown")):
            client = Mock()
            client.api.side_effect = [{"items": [PRICE, {**PRICE, "id": "a2"}]}, settings]
            items = self.schedules(client, "list")["items"]
            self.assertEqual([item["alerts"]["status"] for item in items], [status, status])
            self.assertNotIn("private", str(items[0]["alerts"]))
            self.assertEqual(client.api.call_args_list, [call("schedules"), call("notifications")])
            client.api.side_effect = [{"id": "a1", "restored": True}, {"items": [PRICE]}, settings]
            self.assertEqual(self.schedules(client, "restore", "a1")["alerts"], items[0]["alerts"])

    def test_a_failed_readback_preserves_the_successful_write_and_id(self):
        client = Mock()
        client.api.side_effect = [{"id": "a1", "revision": "ok"}, WaymarkError("private", "ACCESS_DENIED")]
        result = self.schedule(client)
        self.assertEqual(result["revision"], "ok")
        self.assertEqual(result["id"], "a1")
        self.assertIn("Could not verify", result["note"])
        self.assertNotIn("private", str(result))

    def test_below_overrides_percent_and_preserves_stock_choice(self):
        for when, extra in (("any", " or stock changes"), ("restock", " or back in stock"), ("cheaper", "")):
            client = Mock()
            recipe = {"id": "watch.prices", "inputs": {"when": when, "below": 80, "percent": 5}}
            client.api.side_effect = [{"id": "a1"}, {"items": [{**PRICE, "recipe": recipe}]}, {"channels": []}]
            result = self.schedule(client)
            self.assertEqual(result["rule"], "price below 80" + extra)
            self.assertEqual(result["alerts"]["status"], "unconfigured")

    def test_text_numbers_and_list_filters_use_the_saved_values(self):
        watches = [{"id": "watch.prices", "inputs": {"when": "cheaper", "percent": "0", "below": "0"}},
                   {"id": "watch.hot-lists", "inputs": {"words": "high speed", "sites": ["a", "b"], "posts": True, "topics": 2}}]
        client = Mock()
        client.api.return_value = {"items": [{**PRICE, "recipe": recipe, "recipeSaid": {"tell": False}} for recipe in watches]}
        first, second = self.schedules(client, "list")["items"]
        self.assertEqual(first["rule"], "price drops only")
        self.assertEqual(second["rule"], "lists a, b · words high speed · related posts for up to 2 topics")
