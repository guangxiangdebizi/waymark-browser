import contextlib
import io
import unittest
from unittest.mock import Mock, patch

from waymark_browser import app
from waymark_browser.doctor_settings import secret_store_rows, settings_rows, sign_in_rows
from waymark_browser.profile_output import show_profiles

PROBLEM = 'wm_config.json: "hygiene" is not a setting here. Did you mean "browser.hygiene"?'


class DoctorSettingsTests(unittest.TestCase):
    def test_only_repeated_gpu_exits_get_one_line(self):
        client = Mock()
        for count in (0, 1, 3):
            client.api.return_value = {"graphics": {"count": count, "driver": "12", "date": "2026-01-01"}}
            rows = app.graphics_rows(client)
            self.assertEqual(len(rows), int(count > 1))
            if rows:
                self.assertIn("3 unexpected exits in 7 days", rows[0][1])
                self.assertIn("12 2026-01-01", rows[0][1])

    def test_a_key_without_effect_fails_the_doctor_and_is_named(self):
        client, out = Mock(url="http://127.0.0.1:9590"), io.StringIO()
        client.probe_health.return_value = {"ok": True, "version": app.__version__, "settingsProblems": [PROBLEM]}
        with patch.object(app, "Client", return_value=client), contextlib.redirect_stdout(out):
            code = app.doctor(None, None)
        self.assertEqual(code, 1)
        self.assertRegex(out.getvalue(), r"!!\s+Settings\s+1 key in the configuration files has no effect")
        self.assertIn(PROBLEM, out.getvalue())

    def test_good_settings_pass_and_an_app_that_cannot_say_is_not_blamed(self):
        self.assertEqual(settings_rows({"ok": True, "settingsProblems": []}), ([("Settings", "every key in the configuration files is known", True)], []))
        self.assertEqual(settings_rows({"ok": True}), ([], []))
        self.assertTrue(settings_rows(None)[0][0][2])

    def test_the_profiles_listing_names_them_too(self):
        text = show_profiles([{"name": "p", "proxy": "direct", "dir": "d"}], {"writeTarget": "s.json", "writeTargetExists": True, "problems": [PROBLEM]})
        self.assertIn(f"no effect: {PROBLEM}", text)

    def test_lost_sign_ins_fail_the_doctor_and_working_ones_are_not_mentioned(self):
        for verdict, ok in (("fails", False), ("unknown", True)):
            [(name, _, passed)] = sign_in_rows({"cookieProtection": verdict})
            self.assertEqual((name, passed), ("Saved sign-ins", ok))
        for quiet in ({"cookieProtection": "works"}, {"ok": True}, None):
            self.assertEqual(sign_in_rows(quiet), [])

    def test_a_computer_that_keeps_no_key_fails_the_doctor_with_the_way_out(self):
        [(name, detail, passed)] = secret_store_rows({"secrets": {"state": "unavailable", "error": "The key store os-dpapi did not keep a new key: DPAPI: no key. Nothing was saved."}})
        self.assertEqual((name, passed), ("Stored passwords", False))
        self.assertIn("did not keep a new key", detail)
        for quiet in ({"secrets": {"state": "ready"}}, {"secrets": {"state": "unused"}}, {"ok": True}, None):
            self.assertEqual(secret_store_rows(quiet), [])

    def test_the_profiles_listing_passes_the_sign_in_warning_on(self):
        self.assertIn("sign-ins: only until the browser closes", show_profiles([{"name": "p", "proxy": "direct", "dir": "d", "signInWarning": "only until the browser closes"}]))


if __name__ == "__main__":
    unittest.main()
