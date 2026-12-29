import argparse
import os
import tempfile
import unittest
from pathlib import Path

from waymark_browser.cli import build_parser
from waymark_browser.commands.experiment_cmd import experiment_command


class ExperimentTests(unittest.TestCase):
    def test_options_reach_the_runner(self):
        args = build_parser().parse_args(["experiment", "run", "--matrix", "subtract", "--repeat", "3", "--seed", "0"])
        self.assertIsInstance(args, argparse.Namespace)
        self.assertEqual(experiment_command(args, "/app", "node"), ["node", "/app/dist/app/experiment/main.js", "run", "--matrix", "subtract", "--repeat", "3", "--seed", "0"])

    def test_a_matrix_of_ones_own_is_looked_for_where_the_person_is(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(folder.name)
        Path("mine.json").write_text("{}")
        command = experiment_command(build_parser().parse_args(["experiment", "run", "--matrix", "mine.json"]), "/app", "node")
        self.assertEqual(Path(command[-1]), Path(folder.name).resolve() / "mine.json")
        with self.assertRaisesRegex(SystemExit, "subtract, add or a JSON file"):
            experiment_command(build_parser().parse_args(["experiment", "run", "--matrix", "other.json"]), "/app", "node")


if __name__ == "__main__":
    unittest.main()
