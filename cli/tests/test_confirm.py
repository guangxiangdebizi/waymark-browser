from __future__ import annotations

import io
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from waymark_browser.commands.confirm_cmd import pick, run_confirm_cmd, seconds_left, show_pending


def item(request_id: str = "aaaa1111-0000", **more) -> dict:
    until = datetime.now(timezone.utc) + timedelta(seconds=25)
    return {"requestId": request_id, "summary": 'click "Publish"', "url": "https://blog.example/new?x=1", "pageId": 3, "reasons": ["Sends a form."],
            "expiresAt": until.isoformat().replace("+00:00", "Z"), "taskName": "Weekly post",
            "draftPreview": [{"fieldLabel": "Text", "charCount": 11, "snippet": "Hello\nworld", "text": "Hello\nworld"}, {"fieldLabel": "Password", "charCount": 8, "snippet": "", "masked": True}], **more}


class FakeClient:
    def __init__(self, pending: list[dict], headers: dict | None = None):
        self.pending, self.headers, self.sent = pending, headers or {"X-Waymark-Agent": "user", "X-Waymark-Agent-Source": "tty"}, []

    def api(self, path: str, body: dict | None = None) -> dict:
        if body is None:
            return {"pending": self.pending}
        self.sent.append((path, body, self.headers.get("X-Waymark-Local-Settings")))
        return {"ok": True}


def run(client: FakeClient, action: str, request_id: str | None = None, text: str | None = None, takeover: bool = False) -> str:
    out: list = []
    run_confirm_cmd(client, SimpleNamespace(action=action, id=request_id, text=text, takeover=takeover), False, lambda value, _json: out.append(value))
    return str(out[0])


class ConfirmTests(unittest.TestCase):
    def test_list_shows_what_would_be_sent_and_hides_secrets(self):
        shown = show_pending([item()])
        for part in ("aaaa1111", 'click "Publish"', "blog.example", "Weekly post", "Text [11]: Hello / world", "Password [8]: (hidden)", "confirm allow"):
            self.assertIn(part, shown)
        self.assertEqual(show_pending([]), "Nothing waits for your answer.")
        self.assertGreater(seconds_left(item()), 20)

    def test_the_only_one_needs_no_id_and_two_do(self):
        one, two = item(), item("bbbb2222-0000")
        self.assertIs(pick([one], None), one)
        self.assertIs(pick([one, two], "bbbb"), two)
        for pending, wanted in (([one, two], None), ([one], "cccc"), ([], None)):
            with self.assertRaises(SystemExit):
                pick(pending, wanted)

    def test_answers_go_to_the_server_as_a_persons(self):
        client = FakeClient([item()])
        self.assertIn("Allowed once", run(client, "allow", "aaaa", text="Better"))
        self.assertEqual(client.sent, [("safety/pending/aaaa1111-0000/decide", {"decision": "allow", "editedValue": "Better"}, "cli")])
        client = FakeClient([item()])
        self.assertIn("tab 3 is yours", run(client, "deny", takeover=True))
        self.assertEqual(client.sent[0][1], {"decision": "deny-takeover"})

    def test_an_agents_shell_may_look_and_not_answer(self):
        client = FakeClient([item()], {"X-Waymark-Agent": "claude-code", "X-Waymark-Agent-Source": "env"})
        self.assertIn("Publish", run(client, "list"))
        with self.assertRaises(SystemExit) as refused:
            run(client, "allow")
        self.assertIn("answered by a person", str(refused.exception))
        self.assertEqual(client.sent, [])

    def test_options_belong_to_one_answer(self):
        for arguments in ({"action": "deny", "text": "x"}, {"action": "allow", "takeover": True}, {"action": "list", "text": "x"}):
            with self.assertRaises(SystemExit):
                run(FakeClient([item()]), **arguments)

    def test_the_parser_knows_the_command(self):
        from waymark_browser.cli import build_parser
        args = build_parser().parse_args(["confirm", "deny", "aaaa", "--takeover"])
        self.assertEqual((args.action, args.id, args.takeover), ("deny", "aaaa", True))


if __name__ == "__main__":
    with redirect_stdout(io.StringIO()):
        unittest.main()
