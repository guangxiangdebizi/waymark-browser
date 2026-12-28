import unittest
from unittest.mock import patch

from waymark_browser import cli


class SecretsCommandTest(unittest.TestCase):
    def run_cli(self, *argv):
        with patch("waymark_browser.cli.Client") as client, patch("waymark_browser.cli.emit") as emit:
            client.return_value.headers = {}
            client.return_value.api.return_value = {"state": "ready"}
            self.assertIn(cli.main([*argv]), (0, None))
        emit.assert_called_once_with({"state": "ready"}, True)
        return client.return_value

    def test_shows_the_state(self):
        client = self.run_cli("secrets")
        client.api.assert_called_once_with("secrets")

    def test_rotates_as_a_local_program(self):
        client = self.run_cli("secrets", "--rotate")
        client.api.assert_called_once_with("secrets/rotate", {})
        self.assertEqual(client.headers["X-Waymark-Local-Settings"], "1")


if __name__ == "__main__":
    unittest.main()
