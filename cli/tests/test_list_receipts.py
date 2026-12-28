import unittest
from unittest.mock import Mock

from waymark_browser.cli import build_parser
from waymark_browser.commands import recipes_cmd


def receipt(boards, topics=None, preview=None):
    table = {"detail": True, "listReadings": True, "timezone": "Asia/Shanghai", "rows": boards}
    if topics:
        table["topics"] = topics
    return {"run": "r1", "report": {"summary": "Hot lists.", "blocks": [*([preview] if preview else []), table]}}


class ListReceiptsTest(unittest.TestCase):
    def test_count_the_preview_separately_from_all_topics_and_all_rows(self):
        boards = [{"site": "a.example", "list": "Top", "at": "2026-12-26T22:00:00Z", "kind": "read", "rows": 105},
                  {"site": "b.example", "list": "Top", "at": "2026-12-26T22:01:00Z", "kind": "empty", "rows": 0},
                  {"site": "c.example", "list": "Latest", "at": "2026-12-26T22:02:00Z", "kind": "refused", "rows": 0, "detail": "private"}]
        preview = {"topicPreview": True, "title": "Now", "columns": [{"key": "topic"}], "total": 100,
                   "rows": [{"topic": f"Title {n}"} for n in range(30)]}
        run = receipt(boards, {"total": 100, "selected": 100}, preview)
        out = recipes_cmd.receipt_text(run)
        self.assertIn("100 distinct topics, 20 shown", out)
        self.assertIn("Asia/Shanghai", out)
        self.assertIn("2026-12-27 06:00 · a.example · Top · read (105 rows)", out)
        self.assertIn("2026-12-27 06:01 · b.example · Top · empty", out)
        self.assertIn("2026-12-27 06:02 · c.example · Latest · refused", out)
        self.assertNotIn("private", out)
        self.assertNotIn("Title 20", out)
        self.assertEqual(recipes_cmd.list_summary(run), {"topics": {"total": 100, "selected": 100, "shown": 30}})

    def test_no_new_topics_has_a_comparison_time_and_points_to_saved_readings(self):
        boards = [{"site": "a.example", "list": "Top", "at": "2026-12-27T04:00:00Z", "kind": "read", "rows": 2,
                   "comparedWith": "2026-12-26T22:00:00Z"}]
        run = receipt(boards, {"total": 2, "selected": 0, "fresh": 0})
        out = recipes_cmd.receipt_text(run)
        self.assertIn("2 distinct topics, 0 shown", out)
        self.assertIn("no new entries since 2026-12-27 06:00", out)
        self.assertIn("waymark recipes data --kind lists", out)
        self.assertEqual(recipes_cmd.list_summary(run)["dataCommand"], "waymark recipes data --kind lists")
        self.assertEqual(recipes_cmd.list_summary({"report": {"summary": "Old receipt."}}), {})
        failed = receipt([{"site": "a.example", "list": "Top", "kind": "refused", "rows": 0}])
        self.assertNotIn("no new", recipes_cmd.receipt_text(failed))
        self.assertNotIn("dataCommand", recipes_cmd.list_summary(failed))

    def test_run_resume_and_one_saved_receipt_include_the_actual_json_preview(self):
        boards = [{"site": "a.example", "list": "Hot", "at": "2026-12-27T04:00:00Z", "kind": "read", "rows": 100,
                   "comparedWith": "2026-12-26T22:00:00Z"}]
        preview = {"topicPreview": True, "columns": [{"key": "topic"}], "total": 40, "rows": [{"topic": str(i)} for i in range(25)]}
        saved = {**receipt(boards, {"total": 100, "selected": 40, "fresh": 0}, preview), "status": "succeeded"}
        parser = build_parser()
        for command in (["run", "watch.hot-lists"], ["runs", "--run", "r1"], ["resume", "r1"]):
            with self.subTest(command=command):
                client = Mock()
                client.api.return_value = saved
                args = parser.parse_args(["recipes", *command])
                result = recipes_cmd.recipes(client, args, True)
                self.assertEqual(result["topics"], {"total": 100, "selected": 40, "fresh": 0, "shown": 25})
                self.assertEqual(result["dataCommand"], "waymark recipes data --kind lists")
                self.assertEqual(result["report"]["blocks"][-1]["rows"], boards)
                self.assertIn("100 distinct topics, 20 shown", recipes_cmd.recipes(client, args, False))

    def test_legacy_and_non_list_receipts_keep_their_shape(self):
        client = Mock()
        client.api.return_value = {"run": "r1", "report": {"summary": "Older receipt.", "blocks": []}}
        args = build_parser().parse_args(["recipes", "runs", "--run", "r1"])
        self.assertEqual(recipes_cmd.recipes(client, args, True), {"run": "r1", "report": {"summary": "Older receipt.", "blocks": []}})
