"""Every `waymark ...` command that the documentation shows is one that this command line takes (#330: two of them were not)."""
from __future__ import annotations

import contextlib
import io
from pathlib import Path
import re
import shlex
import unittest

from waymark_browser.cli import build_parser
from waymark_browser.commands.recipes_cmd import file_format

REPO = Path(__file__).resolve().parents[2]
if not (REPO / "skills" / "waymark-browser" / "SKILL.md").is_file():
    raise unittest.SkipTest("the documentation is in the full repository, not in a Python sdist")

# What is no command by itself: other ways to write it, an ellipsis, a choice of two, a name for something of the reader's.
SPOKEN = re.compile(r"\.\.\.|…|\[| / |\bCOMMAND\b")
NAMED = re.compile(r"<[^<>]+>|\b(?:N|ID|RUN|PORT)\b|端口")
# The name of a command or of one option in a sentence. It may lack what it needs.
MENTION = re.compile(r"waymark(?: [a-z][a-z-]*)*(?: --[a-z][a-z-]*)?")


def shown() -> dict[str, set[str]]:
    """Each command with the files that show it."""
    files = [*REPO.glob("docs/*.md"), *REPO.glob("README*.md"), REPO / "cli" / "README.md", *REPO.glob("skills/*/SKILL.md")]
    found: dict[str, set[str]] = {}
    for file in files:
        text = file.read_text(encoding="utf-8")
        blocks = [block.replace("\\\n", " ") for block in re.findall(r"^\s*```[a-z]*\n(.*?)^\s*```", text, re.S | re.M)]
        lines = [line for block in blocks for line in re.findall(r"^\s*(?:\$ |> )?(waymark [^\n]+)", block, re.M)]
        for line in lines + re.findall(r"(?<!`)`(waymark [^`\n]+)`(?!`)", text):
            command = re.split(r"\s#\s|\s\|\s|\s&&\s|;\s|\s>\s", line)[0].strip()
            found.setdefault(command, set()).add(file.name)
    return found


def refusal(command: str) -> str | None:
    said = io.StringIO()
    try:
        words = shlex.split(NAMED.sub("7", command))[1:]
        with contextlib.redirect_stderr(said), contextlib.redirect_stdout(io.StringIO()):
            args = build_parser().parse_args(words)
            if args.command == "recipes" and hasattr(args, "out"):
                file_format(args)
    except ValueError:  # a quotation that ends in another line, or at a mark of the text around it
        return None
    except SystemExit as error:
        if error.code in (None, 0) or MENTION.fullmatch(command):
            return None
        return (said.getvalue().strip().splitlines() or [str(error)])[-1]
    return None


class DocumentedCommandsTest(unittest.TestCase):
    def test_each_command_in_the_documentation_is_taken(self):
        commands = {command: files for command, files in shown().items() if not SPOKEN.search(command)}
        self.assertGreater(len(commands), 200, "the documentation shows hundreds of them")
        refused = [f"{', '.join(sorted(files))}: {command}\n    {why}" for command, files in commands.items() if (why := refusal(command))]
        self.assertEqual(refused, [], "\n" + "\n".join(refused))

    def test_a_command_that_is_not_taken_is_found(self):
        self.assertIn("unrecognized arguments", refusal("waymark read --page 2 --limit 1000"))
        self.assertIn("end the name in", refusal("waymark recipes data --out overview.xls"))
        self.assertIsNone(refusal("waymark recipes data --out overview.xlsx"))
        self.assertIsNone(refusal("waymark restore"), "a command that is only named")


if __name__ == "__main__":
    unittest.main()
