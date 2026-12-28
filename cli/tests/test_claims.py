from __future__ import annotations

import unittest
from types import SimpleNamespace

from waymark_browser import identity
from waymark_browser.commands.claims_cmd import run_claims_cmd, show_claims

CLAIM = {"id": "ab12cd34", "kind": "named", "object": "basket", "covers": ["/basket*"], "site": "https://shop.example", "profile": "default",
         "task": {"id": "1", "name": "Shop order"}, "until": "2026-12-23T18:40:00.000Z"}


class FakeClient:
    def __init__(self):
        self.calls: list = []

    def api(self, path: str, body: dict | None = None) -> dict:
        self.calls.append((path, body))
        return {"claims": [CLAIM]} if path == "claims" else {"ok": True}

    def call(self, tool: str, arguments: dict) -> dict:
        self.calls.append((tool, arguments))
        return {**CLAIM, "released": ["basket"]}


def run(action: str, name: str | None = None, page: int | None = None, covers: list[str] | None = None) -> tuple[FakeClient, str]:
    client, out = FakeClient(), []
    run_claims_cmd(client, SimpleNamespace(action=action, name=name, page=page, covers=covers), False, lambda value, _json: out.append(value))
    return client, str(out[0])


class ClaimsTests(unittest.TestCase):
    def test_the_list_says_who_holds_what(self):
        for part in ("ab12cd34", "basket", "shop.example", "/basket*", "Shop order", "18:40"):
            self.assertIn(part, show_claims([CLAIM]))
        self.assertIn("held by you", show_claims([{key: value for key, value in CLAIM.items() if key != "task"}]))
        self.assertEqual(show_claims([]), "No task holds anything.")

    def test_a_task_claims_and_releases(self):
        client, said = run("add", "basket", 3, ["/basket*", "/checkout"])
        self.assertEqual(client.calls, [("tabs", {"action": "claim", "object": "basket", "page": 3, "covers": ["/basket*", "/checkout"]})])
        self.assertIn("Claimed basket", said)
        self.assertEqual(run("release")[0].calls, [("tabs", {"action": "release"})])

    def test_a_person_takes_over_and_lets_go(self):
        self.assertEqual(run("take", "tab-3")[0].calls, [("claims/tab-3/take", {})])
        self.assertEqual(run("free", "ab12cd34")[0].calls, [("claims/ab12cd34/free", {})])
        for action in ("add", "take", "free"):
            with self.assertRaises(SystemExit):
                run(action)

    def test_a_job_is_named_by_option_or_environment(self):
        self.assertEqual(identity.detect(env={}, interactive=False, job="nightly").headers()["X-Waymark-Job"], "nightly")
        self.assertEqual(identity.detect(env={"WAYMARK_JOB": "周报"}, interactive=False).headers()["X-Waymark-Job"], "%E5%91%A8%E6%8A%A5")
        self.assertNotIn("X-Waymark-Job", identity.detect(env={}, interactive=False).headers())


if __name__ == "__main__":
    unittest.main()
