import unittest
from unittest.mock import Mock

from waymark_browser.cli import build_parser
from waymark_browser.ext_commands import run_profiles_cmd
from waymark_browser.profile_output import show_profiles


class ProfileSettingsTests(unittest.TestCase):
    def test_browser_mode_is_independent_of_the_base_engine(self):
        for mode, value in (("original", ""), ("compat", "compat"), ("kernel", "kernel")):
            client = Mock()
            args = build_parser().parse_args(["profiles", "--configure", "work", "--browser-mode", mode])
            run_profiles_cmd(client, args, True, Mock())
            client.call.assert_called_once_with("profiles", {"action": "configure", "profile": "work", "browserMode": value})

    def test_configure_sends_engine_persona_and_languages(self):
        client, emit = Mock(), Mock()
        args = build_parser().parse_args(["profiles", "--configure", "jp", "--engine", "chrome", "--persona", "on", "--languages", "zh-CN,zh,ja-JP"])
        run_profiles_cmd(client, args, True, emit)
        client.call.assert_called_once_with("profiles", {"action": "configure", "profile": "jp", "engine": "chrome", "persona": "on", "languages": "zh-CN,zh,ja-JP"})

    def test_configure_sends_the_hosts_around_the_proxy_as_a_list(self):
        for given, sent in (("git.example.com, *.corp.example.com,10.0.0.0/8", ["git.example.com", "*.corp.example.com", "10.0.0.0/8"]), ("", [])):
            client = Mock()
            run_profiles_cmd(client, build_parser().parse_args(["profiles", "--configure", "work", "--direct-hosts", given]), True, Mock())
            client.call.assert_called_once_with("profiles", {"action": "configure", "profile": "work", "directHosts": sent})

    def test_listing_names_what_waits_and_a_refused_edit(self):
        item = {"name": "jp", "proxy": "direct", "dir": "d", "settingsPending": {"changed": ["geo"], "appliesWhen": "tabs-closed", "nextGeo": {"timezone": "Asia/Seoul", "locale": "ko-KR"}},
                "nextGeo": {"timezone": "America/New_York", "locale": "en-US"}}
        text = show_profiles([item], {"writeTarget": "s.json", "writeTargetExists": True, "reloadError": "profiles.x.geo: expected auto"})
        self.assertIn("changed in the settings file: geo; applies when its tabs are closed, Asia/Seoul (ko-KR)", text)
        self.assertIn("next start: America/New_York (en-US)", text)
        self.assertIn("the last edit was not applied: profiles.x.geo: expected auto", text)

    def test_listing_says_who_looks_names_up_and_what_to_do_about_a_drift(self):
        item = {"name": "jp", "proxy": "pool:auto", "dir": "d", "geoAlignment": "drift", "driftAction": "Park it.", "egress": {"countries": {}, "dns": {"resolver": "198.51.100.53", "country": "KR", "status": "mismatch"}}}
        text = show_profiles([item])
        self.assertIn("DNS: looked up by 198.51.100.53 (KR), not in the country the traffic leaves from", text)
        self.assertIn("geo drift: Park it.", text)

    def test_pool_names_the_resolver_entry_to_approve(self):
        entry = {"subscription": 1, "hosts": 37, "suffixes": ["entry.provider.example"], "servers": ["tcp://dns.provider.example:8080"], "bootstrap": ["223.5.5.5"], "withheld": 1}
        text = show_profiles([{"name": "p", "proxy": "pool:auto", "dir": "d", "pool": {"state": "running", "resolvers": {"suggested": [entry]}}}])
        self.assertIn("37 failing node host(s) of subscription 1", text)
        self.assertIn('{"subscription": 1, "suffixes": ["entry.provider.example"], "servers": ["tcp://dns.provider.example:8080"], "bootstrap": ["223.5.5.5"]}', text)
        self.assertIn("1 more resolver(s) in the feed are not shown", text)



if __name__ == "__main__":
    unittest.main()
