import unittest

from waymark_browser.profile_output import show_profiles


class PoolDiagnosticsTests(unittest.TestCase):
    def test_show_only_diagnostic_fields(self):
        pool = {
            "failure": {"stage": "spawn", "cause": "policy", "evidence": "event-log", "hint": "Check signing",
                        "nextAttempt": "2026-12-14T11:00:00Z", "private": "should-not-appear"},
            "resolvers": {"uncovered": [{"subscription": 2, "hosts": 37}],
                          "conflicts": [{"subscriptions": "1,3", "hosts": 4}]}
        }
        output = show_profiles([{"name": "alpha", "proxy": "pool:auto", "pool": pool}])
        for text in ["spawn/policy", "event-log", "Check signing", "Next retry", "37 host", "1,3"]:
            self.assertIn(text, output)
        self.assertNotIn("should-not-appear", output)
        self.assertNotIn("managed pool", show_profiles([{"name": "beta", "proxy": "direct"}]))
