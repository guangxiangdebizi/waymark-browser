import os
import subprocess
import sys
import unittest
from pathlib import Path

from waymark_browser import callers
from waymark_browser.callers import Process, find

SRC = str(Path(__file__).resolve().parents[1] / "src")


def chain(*rows):
    """(pid, parent, image, command) from the command itself upwards."""
    table = {pid: Process(pid, parent, image) for pid, parent, image, _ in rows}
    said = {pid: command for pid, *_, command in rows}
    return find(rows[0][0], table, said.get, lambda pid: f"s{pid}")


SHELL = (440, 90, "powershell.exe", "powershell.exe")
DESK = (90, 0, "explorer.exe", "explorer.exe")


class WhoRunsIt(unittest.TestCase):
    """#319: what exists for one command only is not the caller."""

    def test_the_launcher_is_passed_over(self):
        for number in (66236, 74004, 28072):
            found = chain((9, number, "python.exe", "python.exe waymark.exe open"), (number, 440, "waymark.exe", "waymark open"), SHELL, DESK)
            self.assertEqual((found.pid, found.above, found.session), (440, (90,), "terminal-440-s440"))

    def test_a_virtual_environment_has_a_python_in_between(self):
        found = chain((9, 8, "python.exe", "x"), (8, 7, "python.exe", r'"C:\venv\Scripts\python.exe" "C:\venv\Scripts\waymark.exe" tabs'), (7, 440, "waymark.exe", "waymark tabs"), SHELL, DESK)
        self.assertEqual(found.pid, 440)
        found = chain((9, 8, "python.exe", "x"), (8, 440, "python.exe", r"C:\venv\Scripts\python.exe -m waymark_browser tabs"), SHELL, DESK)
        self.assertEqual(found.pid, 440)

    def test_a_script_that_calls_us_is_the_caller(self):
        script = (77, 440, "python.exe", r"python.exe D:\jobs\daily.py")
        self.assertEqual(chain((9, 8, "python.exe", "x"), (8, 77, "waymark.exe", "waymark open"), script, SHELL, DESK).pid, 77)
        self.assertEqual(chain((9, 77, "python.exe", "python -m waymark_browser open"), script, SHELL, DESK).pid, 77)

    def test_cmd_for_one_command_and_cmd_for_a_job(self):
        ours = ((9, 8, "python.exe", "x"),)
        for said in (r'C:\Windows\system32\cmd.exe /c ""C:\Py\Scripts\waymark.cmd" open https://a.test/"', r"cmd.exe /d /s /c waymark tabs", r'cmd /c "waymark" tabs'):
            self.assertEqual(chain(*ours, (8, 440, "cmd.exe", said), SHELL, DESK).pid, 440, said)
        for said in (r"cmd.exe /c D:\jobs\daily.cmd", r"cmd.exe", r"cmd.exe /k waymark tabs", r"cmd /c D:\waymark\collect.cmd"):
            self.assertEqual(chain(*ours, (8, 440, "cmd.exe", said), SHELL, DESK).pid, 8, said)

    def test_git_bash_copies_itself_for_a_command(self):
        said = 'bash.exe -c "waymark open a; waymark read"'
        whole = (30, 440, "bash.exe", said)
        self.assertEqual(chain((9, 8, "python.exe", "x"), (8, 31, "waymark.exe", "waymark open a"), (31, 30, "bash.exe", said), whole, SHELL, DESK).pid, 30)
        self.assertEqual(chain((9, 8, "python.exe", "x"), (8, 30, "waymark.exe", "waymark read"), whole, SHELL, DESK).pid, 30)
        # A script that another one runs is a caller of its own; the numbers above it say that they belong together.
        inner = chain((9, 31, "python.exe", "x"), (31, 30, "bash.exe", "bash inner.sh"), (30, 440, "bash.exe", "bash outer.sh"), SHELL, DESK)
        self.assertEqual((inner.pid, inner.above), (31, (30, 440, 90)))

    def test_a_list_with_a_loop_or_a_gap_ends(self):
        self.assertEqual(find(9, {9: Process(9, 8), 8: Process(8, 7), 7: Process(7, 8)}, lambda _: None, lambda _: None).above, (7,))
        self.assertEqual(find(9, {}, lambda _: None, lambda _: None).session, "terminal-0")

    def test_header_has_no_name_of_the_computer(self):
        header = callers.Caller(4711, "a1", (900, 12)).header
        self.assertRegex(header, r"^4711\.900\.12@(win32|darwin|linux)/[0-9a-f]{12}$")


class OnThisComputer(unittest.TestCase):
    """The real list of processes: each command is a new process, and all of them have this test as their caller."""

    def run_it(self, *, shell=False):
        env = {**os.environ, "PYTHONPATH": SRC, "PYTHONDONTWRITEBYTECODE": "1"}
        code = "from waymark_browser import callers; print(callers.caller().header, callers.caller().session)"
        command = [sys.executable, "-c", code]
        return subprocess.run(subprocess.list2cmdline(command) if shell else command, env=env, capture_output=True, text=True, timeout=60, shell=shell).stdout.split()

    def test_three_commands_have_one_caller(self):
        found = [self.run_it() for _ in range(3)] + ([self.run_it(shell=True)] if os.name == "nt" else [])
        self.assertEqual({tuple(row) for row in found}, {tuple(found[0])})
        self.assertEqual(found[0][0].split("@")[0].split(".")[0], str(os.getpid()))
        self.assertRegex(found[0][1], rf"^terminal-{os.getpid()}-[0-9a-f]+$")


if __name__ == "__main__":
    unittest.main()
