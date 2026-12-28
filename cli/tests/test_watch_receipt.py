import io
import json
import unittest
from unittest.mock import Mock, call, patch

from waymark_browser.cli import build_parser
from waymark_browser.client import WaymarkError
from waymark_browser.commands.recipes_cmd import recipes
from waymark_browser.commands.schedules_cmd import schedules


PRICE = {"id": "a1", "name": "Prices", "enabled": True, "interval": {"every": 6, "unit": "hours"},
         "timezone": "Asia/Shanghai", "nextAt": "2026-12-27T01:00:00Z",
         "recipe": {"id": "watch.prices", "inputs": {"when": "cheaper", "percent": 5, "links": "private link"}},
         "recipeSaid": {"tell": True}}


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
