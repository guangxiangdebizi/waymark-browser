import argparse
import unittest

from waymark_browser.cli import build_parser
from waymark_browser.commands.experiment_cmd import experiment_command


class ExperimentTests(unittest.TestCase):
    def test_options_reach_the_runner(self):
        args = build_parser().parse_args(["experiment", "run", "--matrix", "subtract", "--repeat", "3", "--seed", "0"])
        self.assertIsInstance(args, argparse.Namespace)
        self.assertEqual(experiment_command(args, "/app", "node"), ["node", "/app/dist/app/experiment/main.js", "run", "--matrix", "subtract", "--repeat", "3", "--seed", "0"])


if __name__ == "__main__":
    unittest.main()
