"""#454: a pull request or a release that holds more than a release lists is refused, also when a later commit removes it."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/release_tree.py"
LIST = "scripts/release-paths.json"


@unittest.skipUnless(SCRIPT.is_file(), "needs the repository")
class ReleaseTree(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="wm-tree-")
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q", "-b", "main")
        self.commit({"src/a.ts": "1", LIST: json.dumps({"top": ["src", "scripts", "README.md"]})})

    def git(self, *words):
        return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *words], cwd=self.repo, check=True,
                              stdout=subprocess.PIPE, encoding="utf-8").stdout.strip()

    def commit(self, files):
        for name, text in files.items():
            path = self.repo / name
            if text is None:
                path.unlink()
                continue
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-qm", "x")
        return self.git("rev-parse", "HEAD")

    def look(self, *words):
        done = subprocess.run([sys.executable, str(SCRIPT), "--repo", str(self.repo), *words], stdout=subprocess.PIPE, encoding="utf-8")
        return done.returncode, done.stdout

    def test_what_the_list_names_passes_and_anything_else_is_named(self):
        base = self.commit({"README.md": "r"})
        self.assertEqual(self.look(), (0, ""))
        self.commit({"notes/today.md": "x"})
        code, said = self.look()
        self.assertEqual(code, 1)
        self.assertIn("notes (in ", said)
        self.assertEqual(self.look(base)[0], 0)

    def test_what_a_later_commit_removes_is_still_in_the_history(self):
        base = self.git("rev-parse", "HEAD")
        held = self.commit({"export.csv": "1"})
        self.commit({"export.csv": None})
        self.assertEqual(self.look()[0], 0)
        code, said = self.look("--since", base)
        self.assertEqual((code, held[:12] in said), (1, True))

    def test_the_list_names_nothing_that_is_gone(self):
        if not (ROOT / ".git").exists():
            self.skipTest("needs the repository")
        here = {name.split("/")[0] for name in subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT, encoding="utf-8").split("\0") if name}
        listed = json.loads((ROOT / LIST).read_text(encoding="utf-8"))["top"]
        self.assertEqual([name for name in listed if name not in here], [])
        self.assertEqual(listed, sorted(set(listed)))


if __name__ == "__main__":
    unittest.main()
