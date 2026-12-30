import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr
from datetime import datetime
from pathlib import Path
from unittest import mock

from waymark_browser.cli import build_parser
from waymark_browser.commands.recipes_cmd import receipt_text, recipes, script_line


def here(text):
    """A time of the app by the clock of this computer."""
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d %H:%M")


class FakeClient:
    def __init__(self, answers):
        self.answers, self.calls, self.headers = answers, [], {}

    def api(self, path, body=None, method=None):
        self.calls.append((f"{method} {path}" if method else path, body))
        path = self.calls[-1][0]
        for prefix, answer in self.answers:
            if path.startswith(prefix):
                return answer(body) if callable(answer) else answer
        raise AssertionError(f"unexpected {path}")


RECEIPT = {"run": "r1", "recipe": {"id": "studio.publish-video", "version": "1.0.0"}, "profile": "default", "status": "gated",
           "phases": [{"name": "upload", "title": "Upload the video", "effect": "draft", "status": "done", "ms": 1500},
                      {"name": "publish", "effect": "publish", "status": "gated"}],
           "checks": [{"field": "title", "ok": True}, {"field": "chapters", "ok": False, "actual": "自动生成", "expected": "Arrival"}],
           "fields": {"moderation": None}, "next": "A person can allow \"publish\" for this run."}


class RecipesCommandTest(unittest.TestCase):
    def parse(self, *argv):
        return build_parser().parse_args(["recipes", *argv])

    def test_run_sends_typed_inputs_and_a_grant_and_waits_for_the_receipt(self):
        client = FakeClient([("recipes/studio.publish-video/run", {**RECEIPT, "status": "running"}), ("recipes/runs/r1", RECEIPT)])
        args = self.parse("run", "studio.publish-video", "--input", "title=Three days", "--input", 'tags=["a","b"]', "--input", "count=3", "--grant", "publish", "--profile", "studio")
        out = recipes(client, args, False)
        path, body = client.calls[0]
        self.assertEqual(body, {"inputs": {"title": "Three days", "tags": ["a", "b"], "count": 3}, "profile": "studio", "grant": "publish", "via": "cli"})
        self.assertIn("⏸ publish (publish)", out)
        self.assertIn("✗ check chapters", out)
        self.assertIn("next:", out)

    def test_a_run_and_a_schedule_may_get_more_time_than_the_recipe_has(self):
        client = FakeClient([("recipes/creators.works-tracker/run", RECEIPT), ("recipes/creators.works-tracker/schedule", {"id": "s1"}), ("schedules", {"items": []})])
        recipes(client, self.parse("run", "creators.works-tracker", "--limit-minutes", "600", "--no-wait"), True)
        recipes(client, self.parse("schedule", "creators.works-tracker", "--limit-minutes", "600"), True)
        self.assertEqual([body["limitMinutes"] for _, body in client.calls if body], [600, 600])

    def test_a_script_becomes_an_automation_in_one_command(self):
        draft = {"name": "Stock", "description": "Looks at a shop.", "source": {"path": "x"}, "with": "python", "args": [], "effect": "draft",
                 "inputs": {"type": "object", "properties": {"day": {"type": "integer", "default": 7}, "shop": {"type": "string", "description": "Its address"}}, "required": ["shop"]},
                 "notes": [{"code": "PACKAGES_MISSING", "text": "The Python on this computer does not have: httpx."}]}
        done = {"run": "r1", "recipe": {"id": "mine.stock", "version": "1.0.0"}, "profile": "default", "status": "succeeded", "programs": {"run": {}}, "rows": {"count": 1},
                "report": {"summary": "3 are low", "blocks": [{"type": "table", "rows": [{"item": "shoes", "left": 2}], "total": 1}]}, "files": [{"name": "a.csv", "bytes": 1200}]}
        with tempfile.TemporaryDirectory() as folder:
            script = Path(folder) / "stock it.py"
            script.write_text("print(1)", "utf-8")
            client = FakeClient([("recipes/inspect", draft), ("recipes/add", {"id": "mine.stock", "version": "1.0.0"}), ("recipes/mine.stock/run", {**done, "status": "running"}), ("recipes/runs/r1", done)])
            out = recipes(client, self.parse("add", str(script), "--name", "Low stock", "--input", "shop=https://a.example", "--limit-minutes", "5", "--run"), False)
            self.assertEqual(client.calls[0], ("recipes/inspect", {"path": str(script.resolve())}))
        given = client.calls[1][1]
        self.assertEqual((given["via"], given["draft"]["name"], given["draft"]["limitMinutes"], given["draft"]["inputs"]["properties"]["shop"]["default"]), ("cli", "Low stock", 5, "https://a.example"))
        for said in ("shop (text, needed", "! The Python on this computer does not have: httpx.", "Added: mine.stock 1.0.0", "3 are low", "shoes · left 2", "Files: a.csv (1,200 bytes)", "waymark recipes log r1"):
            self.assertIn(said, out)
        with self.assertRaises(SystemExit):
            recipes(FakeClient([("recipes/inspect", draft)]), self.parse("add", "x.py", "--input", "size=1"), False)
        checked = FakeClient([("recipes/inspect", draft)])
        self.assertIn("It wants to be told:", recipes(checked, self.parse("add", "python D:\\kit\\run.py --day 3", "--check"), False))
        self.assertEqual(checked.calls, [("recipes/inspect", {"path": "python D:\\kit\\run.py --day 3"})])

    def test_a_script_named_in_a_line_is_found_from_here_and_a_change_is_called_one(self):
        with tempfile.TemporaryDirectory() as folder:
            script, before = Path(folder).resolve() / "card it.py", os.getcwd()
            script.write_text("print(1)", "utf-8")
            os.chdir(folder)
            try:
                lines = [script_line(["python \"card it.py\" trends --day 3"]), script_line(["card it.py", "trends"]), script_line(["python D:\\kit\\run.py \"two words\""])]
            finally:
                os.chdir(before)
        self.assertEqual(lines, [f'python "{script}" trends --day 3', f'"{script}" "trends"', 'python D:\\kit\\run.py "two words"'])
        draft = {"name": "Card", "source": {"path": "x"}, "inputs": {"properties": {}}}
        client = FakeClient([("recipes/inspect", draft), ("recipes/add", {"id": "mine.card", "version": "1.1.0", "was": "1.0.0"})])
        self.assertIn("Changed: mine.card 1.1.0 (it was 1.0.0)", recipes(client, self.parse("add", "card.py", "--id", "mine.card"), False))
        self.assertEqual(client.calls[1][1]["draft"]["id"], "mine.card")

    def test_a_script_is_scheduled_in_words_read_line_by_line_and_taken_away(self):
        draft = {"name": "Stock", "source": {"path": "x"}, "inputs": {"properties": {}}, "when": "every day 08:30"}
        client = FakeClient([("recipes/inspect", draft), ("recipes/add", {"id": "mine.stock", "version": "1.0.0"}), ("recipes/mine.stock/schedule", {"id": "s1"}), ("schedules", {"items": []})])
        recipes(client, self.parse("add", "x.py"), True)
        self.assertIn(("recipes/mine.stock/schedule", {"when": "every day 08:30", "via": "cli"}), client.calls)
        recipes(client, self.parse("schedule", "mine.stock", "--when", "every 2 hours"), True)
        self.assertEqual([body for path, body in client.calls if path.endswith("/schedule")][-1], {"inputs": {}, "when": "every 2 hours", "via": "cli"})
        log = FakeClient([("recipes/runs/r1/log", {"text": "08:30:01 one\n08:30:02 ! two\n", "more": 1000})])
        self.assertEqual(recipes(log, self.parse("log", "r1"), False), "… 1,000 bytes before this\n08:30:01 one\n08:30:02 ! two")
        gone = FakeClient([("DELETE recipes/mine.stock", {"id": "mine.stock", "schedules": ["s1"]})])
        self.assertIn("with 1 of its schedules", recipes(gone, self.parse("remove", "mine.stock"), False))

    def test_resume_after_a_look_says_what_was_seen(self):
        client = FakeClient([("recipes/runs/r1/resume", RECEIPT)])
        recipes(client, self.parse("resume", "r1", "--phase", "upload", "--happened", "yes"), True)
        self.assertEqual(client.calls[0][1]["looked"], {"phase": "upload", "happened": True})
        with self.assertRaises(SystemExit):
            recipes(client, self.parse("resume", "r1", "--phase", "upload"), True)

    def test_schedule_with_an_interval_and_a_grant(self):
        client = FakeClient([("recipes/creators.works-tracker/schedule", lambda body: {"id": "s1", "body": body}), ("schedules", {"items": []})])
        answer = recipes(client, self.parse("schedule", "creators.works-tracker", "--every", "6h", "--days", "1,3,5"), True)
        self.assertEqual(answer["body"]["interval"]["unit"], "hours")
        self.assertEqual(answer["body"]["days"], [1, 3, 5])
        with self.assertRaises(SystemExit):
            recipes(client, self.parse("schedule", "x", "--every", "soon"), True)

    def test_a_grant_is_for_what_stands_there_unless_somebody_says_otherwise(self):
        plan = {"id": "s1", "name": "Daily video", "enabled": True, "said": "every day 09:00", "timezone": "UTC", "recipe": {"id": "studio.publish-video", "inputs": {}, "grant": {"effect": "publish", "covers": "content"}}}
        client = FakeClient([("recipes/studio.publish-video/schedule", {"id": "s1"}), ("schedules", {"items": [plan]})])
        said = recipes(client, self.parse("schedule", "studio.publish-video", "--grant", "publish"), False)
        self.assertNotIn("covers", client.calls[0][1])
        self.assertIn("It may publish at its times, with the inputs and the account you saw. What an agent changes later waits for you.", said)
        recipes(client, self.parse("schedule", "studio.publish-video", "--grant", "publish", "--covers", "any"), False)
        self.assertEqual(client.calls[2][1]["covers"], "any")

    def test_what_waits_is_shown_and_only_that_is_allowed(self):
        plan = {"id": "s1", "name": "Daily video", "revision": "r" * 64, "recipe": {"id": "x", "grant": {"effect": "publish", "covers": "content"}},
                "look": {"said": "Codex changed this after you allowed it: Title.", "run": "run1", "changed": [{"key": "title", "name": "Title", "was": "Three days", "is": "Buy my coins"}]}}
        client = FakeClient([("schedules", {"items": [plan]}), ("recipes/schedules/s1/grant", {"id": "s1", "goesOn": True})])
        shown = io.StringIO()
        with self.assertRaises(SystemExit), redirect_stderr(shown), mock.patch("sys.stdin", io.StringIO("")):
            recipes(client, self.parse("allow", "s1"), False)
        self.assertIn("was: Three days\n    now: Buy my coins", shown.getvalue())
        self.assertEqual([path for path, _ in client.calls], ["schedules"])
        self.assertIn("goes on", recipes(client, self.parse("allow", "s1", "--yes"), False))
        self.assertEqual(client.calls[-1][1], {"effect": "publish", "covers": "content", "revision": "r" * 64, "go": "run1", "via": "cli"})
        self.assertEqual(client.headers["X-Waymark-Local-Settings"], "cli")
        with self.assertRaises(SystemExit):
            recipes(client, self.parse("allow", "s2", "--yes"), False)

    def test_a_run_by_hand_that_waits_is_allowed_by_itself(self):
        plan = {"id": "s1", "name": "Trip video", "revision": "r" * 64, "recipe": {"id": "x", "effects": "publish"}, "look": {"said": "Stopped at the draft, waiting for you", "run": "run1", "recipeRun": "r1"}}
        client = FakeClient([("schedules", {"items": [plan]}), ("recipes/schedules/s1/grant", {"id": "s1", "goesOn": True})])
        self.assertIn("goes on", recipes(client, self.parse("allow", "s1", "--yes"), False))
        self.assertEqual(client.calls[-1][1], {"effect": "publish", "covers": "run", "revision": "r" * 64, "go": "run1", "via": "cli"})
        with self.assertRaises(SystemExit):
            recipes(client, self.parse("allow", "s1", "--yes", "--covers", "any"), False)
        plan["look"] = None
        with self.assertRaises(SystemExit):
            recipes(client, self.parse("allow", "s1", "--yes"), False)

    def test_list_names_what_each_recipe_opens_and_how_far_it_goes(self):
        client = FakeClient([("recipes", {"recipes": [{"id": "studio.publish-video", "version": "1.0.0", "effects": "publish", "sites": ["studio.example"], "installed": {"version": "1.0.0"}}]})])
        out = recipes(client, self.parse("list", "--effect", "publish"), False)
        self.assertEqual(client.calls[0][0], "recipes?effect=publish")
        self.assertIn("publish", out)
        self.assertIn("installed 1.0.0", out)

    def test_recipes_alone_is_the_list_and_sites_are_counted_and_not_cut(self):
        strategy = {"id": "watch.hot-lists", "version": "1.0.1", "effects": "read", "sites": ["github.com", "reddit.com", "weibo.com", "douyin.com"], "ready": True}
        client = FakeClient([("recipes", {"recipes": [strategy]})])
        self.assertRegex(recipes(client, self.parse(), False), r"^watch\.hot-lists +1\.0\.1 +read +github\.com, reddit\.com \+2 +ready$")
        self.assertEqual(client.calls[0][0], "recipes")

    def test_show_says_what_to_fill_in_and_gives_commands_that_work(self):
        recipe = {"id": "watch.hot-lists", "name": "Hot lists", "version": "1.0.1", "effects": "read", "ready": True, "description": "What is new on the hot lists.", "inputs": {
            "required": ["sites"], "order": ["sites", "words", "tell"], "properties": {
                "sites": {"title": "Lists", "type": "array", "items": {"type": "string", "enum": ["weibo.com", "douyin.com", "v2ex.com"]}, "default": ["weibo.com"]},
                "words": {"title": "Words that matter to you", "description": "With commas between them.", "type": "string", "default": ""},
                "tell": {"title": "Tell me", "type": "boolean", "default": False}}},
            "runs": [{"run": "r9", "startedAt": "2026-12-26T05:00:00.000Z", "status": "succeeded", "report": {"summary": "75 new.", "blocks": ["x" * 9000]}}]}
        out = recipes(FakeClient([("recipes/watch.hot-lists", recipe)]), self.parse("show", "watch.hot-lists"), False)
        self.assertLess(len(out), 1200)
        for part in ("only reads · ready", '  sites (list, needed, without it ["weibo.com"]): Lists', "    one or more of: weibo.com, douyin.com, v2ex.com", "  words (text): Words that matter to you. With commas between them",
                     """waymark recipes run watch.hot-lists --input 'sites=weibo.com,douyin.com'""", "--time 09:00", f"  {here('2026-12-26T05:00:00.000Z')} succeeded: 75 new."):
            self.assertIn(part, out)
        self.assertEqual(recipes(FakeClient([("recipes/watch.hot-lists", recipe)]), self.parse("show", "watch.hot-lists"), True), recipe)

    def test_a_schedule_says_when_by_whose_clock_and_whether_anybody_is_told(self):
        plan = {"id": "s1", "recipe": {"id": "watch.pages"}, "recipeSaid": {"tell": True}, "name": "Pages: Terms", "time": "09:00", "timezone": "Asia/Shanghai", "days": [1, 2, 3, 4, 5, 6, 7], "nextAt": "2026-12-27T01:00:00.000Z"}
        answers = [("recipes/watch.pages/schedule", {"id": "s1", "revision": "x"}), ("schedules", {"items": [{"id": "s0"}, plan]}), ("notifications", {"channels": []})]
        out = recipes(FakeClient(answers), self.parse("schedule", "watch.pages", "--input", "links=https://a.example"), False)
        lines = out.splitlines()
        self.assertRegex(lines.pop(1), r"^  every day at 09:00 \(Asia/Shanghai\); next: (2026-12-27 09:00$|" + here(plan["nextAt"]) + r" by the clock of this computer \(UTC[+-]\d{4}\)$)")
        self.assertEqual(lines, ["Scheduled: Pages: Terms", "  It runs while Waymark is open.", "  First reading: at that time, or now with: waymark schedules run s1",
                                            "  What it finds: waymark schedules runs s1", "  No chat or phone is set up for alerts. Open Settings → Notifications in the console."])
        plan["interval"] = {"every": 6, "unit": "hours"}
        plan["recipeSaid"]["tell"] = False
        quiet = recipes(FakeClient(answers), self.parse("schedule", "watch.pages", "--input", "links=https://a.example", "--input", "tell=false"), False)
        self.assertIn("  every 6 hours (Asia/Shanghai); next: ", quiet)
        self.assertIn("Alerts for findings are off.", quiet)

    def test_save_script_keeps_the_inputs_named_and_fixes_the_others(self):
        client = FakeClient([("recipes/from-script", lambda body: body)])
        body = recipes(client, self.parse("save-script", "refund", "--keep", "order", "--value", "reason=Arrived broken"), True)
        self.assertEqual((body["inputs"], body["values"]), (["order"], {"reason": "Arrived broken"}))

    def test_what_a_strategy_found_is_a_sentence_and_the_tables_one_reads(self):
        report = {"summary": "1 of 2 products moved.", "blocks": [
            {"type": "table", "title": "Prices", "columns": [{"key": "product", "label": "Product", "link": "url"}, {"key": "now", "label": "Now"}, {"key": "change", "label": "Since last time"}, {"key": "text", "label": "Text"}],
             "rows": [{"product": "Printer", "now": "USD 90", "change": None, "text": "One\nTwo", "url": "https://shop.example/p"}], "total": 30},
            {"type": "table", "title": "All", "detail": True, "columns": [{"key": "x", "label": "X"}], "rows": [{"x": 1}]}]}
        running = {**RECEIPT, "status": "running", "counted": {"done": 1, "total": 2}}
        client = FakeClient([("recipes/watch.prices/run", running), ("recipes/runs/r1", {**RECEIPT, "status": "succeeded", "report": report})])
        out = recipes(client, self.parse("run", "watch.prices", "--input", "links=https://shop.example/p"), False)
        self.assertEqual(out.splitlines()[:8], ["1 of 2 products moved.", "", "Prices (30)", "  Printer · Now USD 90", "    https://shop.example/p", "    | One", "    | Two", "  … 29 more"])
        self.assertNotIn("X 1", out)
        self.assertIn("runs --run r1 --out found.csv", out)

    def test_each_post_about_a_topic_has_its_own_link(self):
        """The link of the topic stood under every post, and the file that was named has no posts (#345)."""
        columns = [{"key": "topic", "label": "Topic", "link": "original"}, {"key": "title", "label": "Title", "link": "url"}]
        rows = [{"topic": "Rail", "original": "https://list.example/1", "title": f"Post {n}", "url": f"https://video.example/{n}"} for n in (1, 2)]
        lines = receipt_text({**RECEIPT, "report": {"summary": "Two.", "blocks": [{"type": "table", "title": "Posts", "apart": True, "columns": columns, "rows": rows}]}}).splitlines()
        self.assertEqual(lines[2:], ["Posts (2)", "  Rail · Title Post 1", "    Topic https://list.example/1", "    Title https://video.example/1", "  Rail · Title Post 2", "    Title https://video.example/2",
                                     "", "All of it, Posts on a sheet of its own: waymark recipes runs --run r1 --out found.xlsx"])

    def test_reader_clock_is_not_the_client_clock(self):
        result = {"timezone": "Asia/Shanghai", "rows": [{"site": "news.example", "readAt": "2026-12-26T19:37:00Z", "published": "2026-12-25T11:05:00Z"}]}
        client = FakeClient([("recipes/collected?", result)])
        self.assertEqual(recipes(client, self.parse("data"), False), "2026-12-27 03:37 · news.example · published 2026-12-25 19:05")

    def test_all_of_a_run_and_all_that_was_read_up_to_now(self):
        hot = {"readAt": "2026-12-26T05:00:00.000Z", "site": "douyin.com", "list": "hot.list", "of": "Hot", "rank": 3, "title": "A", "heat": 12345, "url": "https://d.example/1"}
        film = {"readAt": "2026-12-26T05:00:00.000Z", "site": "youtube.com", "list": "search.works", "of": "word", "rank": 1, "title": "B", "published": "2023-12-26T05:00:00.000Z", "publishedTo": "year", "views": 70000}
        offer = {"readAt": "2026-12-26T05:00:00.000Z", "site": "shop.example", "list": "product.offer", "of": "C", "title": "C", "price": 89.89, "currency": "$", "available": True}
        client = FakeClient([("recipes/collected?", {"rows": [hot, film, offer]})])
        client.file = lambda path: client.calls.append((path, None)) or b"a,b\n1,2\n"
        self.assertEqual(recipes(client, self.parse("runs", "--run", "r1", "--format", "csv"), False), "a,b\n1,2\n")
        self.assertEqual(client.calls[0][0], "recipes/runs/r1?format=csv")
        read = here(hot["readAt"])
        self.assertEqual(recipes(client, self.parse("data", "--kind", "lists", "--site", "douyin.com", "--text", "打印", "--text", "纸", "--limit", "5"), False).splitlines(),
                         [f"{read} · douyin.com · Hot #3 · A · heat 12,345 · https://d.example/1", f"{read} · youtube.com · word · B · published 2023 · views 70,000", f"{read} · shop.example · C · C · price 89.89 $"])
        self.assertEqual(client.calls[1][0], "recipes/collected?kind=lists&site=douyin.com&text=%E6%89%93%E5%8D%B0&text=%E7%BA%B8&limit=5")

    def test_a_table_goes_to_a_file_whose_name_says_the_format(self):
        client = FakeClient([])
        client.file = lambda path: client.calls.append((path, None)) or "\ufeff标题\r\n高铁\r\n".encode("utf-8")
        with tempfile.TemporaryDirectory() as folder:
            to = Path(folder) / "new" / "hot.csv"
            self.assertIn(str(to.resolve()), recipes(client, self.parse("data", "--text", "高铁", "--out", str(to)), False))
            self.assertEqual(to.read_bytes(), "\ufeff标题\r\n高铁\r\n".encode("utf-8"))
            recipes(client, self.parse("runs", "--run", "r1", "--out", str(Path(folder) / "all.json")), False)
            book = Path(folder) / "overview.xlsx"
            client.file = lambda path: client.calls.append((path, None)) or b"PK\x03\x04\xff\xfe"
            recipes(client, self.parse("data", "--out", str(book)), False)
            self.assertEqual(book.read_bytes(), b"PK\x03\x04\xff\xfe", "a workbook is no text and arrives as it was sent (#330)")
        self.assertEqual([path for path, _ in client.calls], ["recipes/collected?text=%E9%AB%98%E9%93%81&format=csv", "recipes/runs/r1?format=json", "recipes/collected?format=xlsx"])
        for wrong in (("data", "--out", "hot.txt"), ("runs", "--out", "hot.csv"), ("data", "--format", "xlsx")):
            with self.assertRaises(SystemExit):
                recipes(client, self.parse(*wrong), False)

    def test_a_list_of_runs_says_when_and_what_and_a_manual_run_sends_no_alerts(self):
        done = {**RECEIPT, "status": "succeeded", "startedAt": "2026-12-26T05:00:00.000Z", "recipe": {"id": "watch.prices", "version": "1.0.0"}, "inputs": {"links": "x", "tell": True}, "report": {"summary": "Nothing moved.", "blocks": []}}
        failed = {**done, "run": "r2", "status": "failed", "report": None, "error": {"message": "No way out."}}
        self.assertEqual(recipes(FakeClient([("recipes/runs", {"runs": [done, failed]})]), self.parse("runs"), False).splitlines(),
                         [f"{here(done['startedAt'])} · watch.prices · succeeded: Nothing moved.", "  r1", f"{here(done['startedAt'])} · watch.prices · failed: No way out.", "  r2"])
        for tell in (True, False):
            client = FakeClient([("recipes/watch.prices/run", {**done, "inputs": {"tell": tell}})])
            args = self.parse("run", "watch.prices", "--input", "links=x")
            self.assertIn("Manual runs do not send scheduled alerts.", recipes(client, args, False))
            self.assertEqual(recipes(client, args, True)["alerts"]["status"], "manual")

    def test_receipt_text_of_a_list_reader_counts_sites(self):
        text = receipt_text({**RECEIPT, "phases": [], "checks": [], "rows": {"count": 42}, "sites": {"bilibili.com": {"due": 3, "read": 2, "failed": 1, "refused": 0, "works": 42, "missed": ["Old name (search-by-name: 0 rows)"]}}})
        self.assertIn("rows: 42", text)
        self.assertIn("2 of 3 read", text)
        self.assertIn("Old name", text)


if __name__ == "__main__":
    unittest.main()
