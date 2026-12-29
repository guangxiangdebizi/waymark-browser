"""`read --grep`: what was typed is what is looked for, in Git Bash too (#375); and an answer names its tab (#374)."""
import argparse
import contextlib
import io
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from waymark_browser import cli
from waymark_browser.cli_format import show_read
from waymark_browser.cli_input import as_typed, git_bash_root

try:
    from .test_cli_io import SRC, CliIoTests, Fake
except ImportError:  # unittest, started inside the folder
    from test_cli_io import SRC, CliIoTests, Fake

ROOT = "C:/Program Files/Git"
GIT_BASH = next((str(path) for path in (Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git" / "bin" / "bash.exe",) if os.name == "nt" and path.is_file()), None)


class Patterns(CliIoTests):
    def test_a_pattern_that_git_bash_took_for_a_path_is_put_back(self):
        for typed in ("/a|b/", "/播放|弹幕|2025-/", "/total: .*/i"):
            self.assertEqual(as_typed(ROOT + typed, lambda: ROOT), typed)
            self.assertEqual(as_typed((ROOT + typed).replace("/", "\\", 2), lambda: ROOT)[1:], typed[1:])
        for left in ("refund", "/a|b/", "C:/other/place/", None, "", "C:/Program Files/Gitter/x/"):
            self.assertEqual(as_typed(left, lambda: ROOT), left)
        self.assertEqual(as_typed(ROOT + "/a/", lambda: None), ROOT + "/a/")

    def test_the_folder_of_git_bash(self):
        class Said:
            stdout = "C:/Program Files/Git/\n"
        self.assertIsNone(git_bash_root({}))
        # cygpath answers in UTF-8, also where Git is in the folder of a user called Jörg.
        says = [sys.executable, "-c", "import sys; sys.stdout.buffer.write('C:/Users/Jörg/Git/\\n'.encode('utf-8'))"]
        self.assertEqual(git_bash_root({"MSYSTEM": "MINGW64"}, lambda _command, **more: subprocess.run(says, **more)), "C:/Users/Jörg/Git")
        self.assertEqual(git_bash_root({"MSYSTEM": "MINGW64"}, lambda *a, **k: Said), ROOT)
        def missing(*_a, **_k):
            raise FileNotFoundError
        for folder in (r"C:\Program Files\Git\bin", r"C:\Program Files\Git\usr\bin", r"C:\Program Files\Git"):
            self.assertEqual(git_bash_root({"MSYSTEM": "MINGW64", "EXEPATH": folder}, missing), ROOT)
        self.assertIsNone(git_bash_root({"MSYSTEM": "MINGW64"}, missing))

    def test_an_expression_no_shell_touches(self):
        self.run_cli("read", "2", "--grep-re", r"a|b/\d+")
        self.assertEqual(self.sent()["grep"], r"/a|b/\d+/i")
        with self.assertRaisesRegex(SystemExit, "not both"):
            self.run_cli("read", "2", "--grep", "a", "--grep-re", "b")

    def test_nothing_found_says_how_it_was_looked_for(self):
        def none(**given):
            return show_read({"text": "", "matches": 0}, argparse.Namespace(page=1, html=False, **{"grep": None, "grep_re": None, **given}))
        with patch.dict(os.environ, {"MSYSTEM": ""}):
            self.assertIn("--grep-re 'views|ago'", none(grep="views|ago"))
            self.assertEqual(none(grep="refund"), "No lines match 'refund'.")
            self.assertEqual(none(grep="/a|b/i", grep_re="a|b"), "No lines match '/a|b/i'.")
        with patch.dict(os.environ, {"MSYSTEM": "MINGW64"}):
            self.assertIn("Git Bash changes", none(grep="//d+/"))

    @unittest.skipUnless(GIT_BASH, "Git for Windows is not here")
    def test_through_the_real_git_bash(self):
        env = {**os.environ, "PYTHONPATH": SRC, "PY": sys.executable, "AT": self.url}
        for given, sent in (("--grep '/播放|弹幕|抽成/'", "/播放|弹幕|抽成/"), ("--grep '/a|b/i'", "/a|b/i"), (r"--grep-re '\d+ (views|ago)'", r"/\d+ (views|ago)/i"), ("--grep 'refund'", "refund")):
            done = subprocess.run([GIT_BASH, "-c", f'"$PY" -m waymark_browser --url "$AT" read 2 {given}'], env=env, capture_output=True, timeout=60)
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(self.sent()["grep"], sent)
        subprocess.run([GIT_BASH, "-c", '"$PY" -m waymark_browser --url "$AT" call read page=2 grep=/a|b/'.replace("grep=/a|b/", "'grep=/a|b/'")], env=env, capture_output=True, timeout=60)
        self.assertEqual(self.sent()["grep"], "/a|b/")


class WhichTab(CliIoTests):
    def both(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            cli.run(cli.build_parser().parse_args(["--url", self.url, *argv]))
        return out.getvalue(), err.getvalue()

    def test_an_answer_about_the_current_tab_names_it(self):
        for command in (("read",), ("snapshot",)):
            out, err = self.both(*command)
            self.assertTrue(err.startswith("[tab 7: Inbox"), err)
            self.assertNotIn("[tab 7", out)
        self.assertEqual(self.both("read", "7")[1], "")
        self.assertEqual(self.both("--json", "read")[1], "", "JSON has the page in it")


# Only what is new here; the tests of the base class run in their own file.
for case in (Patterns, WhichTab):
    for name in [name for name in dir(CliIoTests) if name.startswith("test_")]:
        setattr(case, name, None)
del CliIoTests

if __name__ == "__main__":
    unittest.main()
