import json
import os
import tempfile
import unittest
from unittest.mock import Mock

from waymark_browser.cli import build_parser
from waymark_browser.ext_commands import run_profiles_cmd


def run(argv, answer=None):
    client, emit = Mock(), Mock()
    client.call.return_value = answer if answer is not None else {}
    code = run_profiles_cmd(client, build_parser().parse_args(["profiles", *argv]), True, emit)
    return client, emit, code


class ProfileLifecycleTests(unittest.TestCase):
    """#114: a profile's life beyond its settings, from the command line."""

    def test_a_name_is_all_create_needs(self):
        client, _, _ = run(["--create", "reader", "--anonymous"])
        client.call.assert_called_once_with("profiles", {"action": "create", "profile": "reader", "anonymous": True})
        client, _, _ = run(["--create", "shop-a"])
        client.call.assert_called_once_with("profiles", {"action": "create", "profile": "shop-a"})
        client, _, _ = run(["--create", "shop-b", "--template", "eu", "--group", "Stores"])
        client.call.assert_called_once_with("profiles", {"action": "create", "profile": "shop-b", "template": "eu", "group": "Stores"})

    def test_each_step_maps_to_one_action(self):
        cases = [
            (["--duplicate", "a", "--to", "b"], {"action": "duplicate", "profile": "a", "to": "b"}),
            (["--delete", "a"], {"action": "delete", "profile": "a"}),
            (["--restore", "a"], {"action": "restore", "profile": "a"}),
            (["--purge", "a"], {"action": "purge", "profile": "a"}),
            (["--trash"], {"action": "trash"}),
            (["--set-group", "a", ""], {"action": "groups", "profile": "a", "group": ""}),
            (["--save-template", "eu", "a"], {"action": "templates", "template": "eu", "profile": "a"}),
            (["--remove-template", "eu"], {"action": "purge", "template": "eu"}),
        ]
        for argv, payload in cases:
            client, _, _ = run(argv)
            client.call.assert_called_once_with("profiles", payload)

    def test_one_step_at_a_time(self):
        with self.assertRaises(SystemExit):
            run(["--delete", "a", "--restore", "b"])
        with self.assertRaises(SystemExit):
            run(["--duplicate", "a"])
        with self.assertRaises(ValueError):
            run(["--create", "a", "--configure", "b", "--geo", "US"])

    def test_export_to_a_file_and_import_says_when_a_row_failed(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = os.path.join(folder.name, "p.json")
        _, emit, code = run(["--export", path], {"formatVersion": 1, "profiles": [{"name": "a", "options": {}}]})
        with open(path, encoding="utf-8") as saved:
            self.assertEqual((code, json.load(saved)["formatVersion"]), (0, 1))
        emit.assert_called_once_with({"exported": 1, "file": path}, True)
        client, _, code = run(["--import", path], {"created": [], "updated": [], "unchanged": [], "failed": [{"row": 0, "error": "x"}]})
        self.assertEqual(client.call.call_args[0][1]["data"]["profiles"][0]["name"], "a")
        self.assertEqual(code, 1)


if __name__ == "__main__":
    unittest.main()


class ProfileExtensionTests(unittest.TestCase):
    """#120: extensions are installed once and listed per profile."""

    def test_install_sends_a_full_path_and_remove_sends_the_id(self):
        client, _, _ = run(["--install-extension", "hello.zip"])
        payload = client.call.call_args[0][1]
        self.assertEqual(payload["action"], "extensions")
        self.assertTrue(os.path.isabs(payload["extension"]) and payload["extension"].endswith("hello.zip"))
        client, _, _ = run(["--remove-extension", "a" * 32])
        client.call.assert_called_once_with("profiles", {"action": "purge", "extension": "a" * 32})
        client, _, _ = run(["--list-extensions"])
        client.call.assert_called_once_with("profiles", {"action": "extensions"})

    def test_configure_takes_a_list_of_ids(self):
        args = build_parser().parse_args(["profiles", "--configure", "work", "--extensions", "a" * 32])
        self.assertEqual(args.patch_extensions, "a" * 32)
        with self.assertRaises(SystemExit):
            run(["--install-extension", "x.zip", "--remove-extension", "y"])
