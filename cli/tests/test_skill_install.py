import json
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path

from waymark_browser import skill_install
from waymark_browser.cli import main


class SkillInstallTests(unittest.TestCase):
    """#110. tests/profile_memory.test.ts compares this with the button in the console."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)

    def run_cli(self, *more):
        out = StringIO()
        with redirect_stdout(out):
            code = main(["install-skills", "--home", str(self.home), *more])
        return code, out.getvalue()

    def test_renew_brings_old_copies_along_and_makes_no_new_one(self):
        for folder in (".claude", ".codex"):
            (self.home / folder).mkdir()
        self.assertEqual(json.loads(self.run_cli("--renew", "--json")[1])["clients"], [], "nothing was there")
        self.run_cli("--client", "claude-code")
        skill = self.home / ".claude/skills/waymark-browser/SKILL.md"
        now = skill.read_bytes()
        old = b"---\nname: waymark-browser\n---\nof an earlier version\n"
        skill.write_bytes(old)
        (skill.parent / skill_install.MARK).write_text(json.dumps({"sha256": skill_install._digest(old)}))
        self.assertEqual([item["client"] for item in json.loads(self.run_cli("--renew", "--json")[1])["clients"]], ["claude-code"])
        self.assertEqual(skill.read_bytes(), now)
        skill.write_text("my own words")
        self.assertEqual(json.loads(self.run_cli("--renew", "--json")[1])["clients"], [])
        self.assertEqual(skill.read_text(), "my own words")

    def test_the_description_says_what_it_is_for_within_what_clients_show(self):
        said = (skill_install.source() / skill_install.NAME / "SKILL.md").read_text("utf-8").split("description: ")[1].split("\n")[0]
        self.assertLess(len(said), 1024)
        if not said.startswith(("'", '"')):
            self.assertNotIn(": ", said, "a YAML plain scalar cannot contain a colon followed by a space")
        for word in ("sign", "collect public data", "keep an eye on", "hot lists", "prices", "changes on a page", "schedule"):
            self.assertIn(word, said)

    def test_names_only_client_gets_the_topic_entry_on_upgrade_without_overwriting_edits(self):
        self.run_cli("--client", "codex")
        base = self.home / ".agents/skills"
        topic = base / "waymark-hot-lists-and-trending-topics/SKILL.md"
        self.assertTrue(topic.is_file())
        text = topic.read_text("utf-8")
        self.assertIn("name: " + topic.parent.name, text)
        self.assertIn("watch.hot-lists", text)
        self.assertIn("../waymark-browser/SKILL.md", text)
        topic.unlink()
        (topic.parent / skill_install.MARK).unlink()
        result = json.loads(self.run_cli("--renew", "--json")[1])
        self.assertEqual([item["client"] for item in result["clients"]], ["codex"])
        self.assertEqual(topic.read_text("utf-8"), text)
        topic.write_text("my own route", "utf-8")
        self.run_cli("--renew")
        self.assertEqual(topic.read_text("utf-8"), "my own route")
        self.assertFalse((self.home / ".claude").exists())

    def test_twice_is_once(self):
        (self.home / ".claude").mkdir()
        code, first = self.run_cli()
        skill = self.home / ".claude/skills/waymark-browser/SKILL.md"
        self.assertEqual((code, skill.is_symlink()), (0, False))
        self.assertIn("installed", first)
        self.assertFalse((self.home / ".codex").exists() or (self.home / ".agents").exists())
        stamp = {path: path.stat().st_mtime_ns for path in self.home.rglob("*")}
        code, second = self.run_cli()
        self.assertIn("already there", second)
        self.assertEqual(stamp, {path: path.stat().st_mtime_ns for path in self.home.rglob("*")}, "nothing is written again")

    def test_edited_copy_stays_until_forced(self):
        skill = self.home / ".agents/skills/waymark-browser/SKILL.md"
        self.run_cli("--client", "codex")
        skill.write_text("mine", "utf-8")
        self.assertIn("left alone", self.run_cli("--client", "codex")[1])
        self.assertEqual(skill.read_text("utf-8"), "mine")
        self.assertIn("updated", self.run_cli("--client", "codex", "--force")[1])
        self.assertEqual(skill.with_name("SKILL.md.bak").read_text("utf-8"), "mine")

    def test_a_folder_that_cannot_be_written_is_said_and_the_others_go_on(self):
        (self.home / ".claude").mkdir()
        (self.home / ".cursor").mkdir()
        (self.home / ".claude/skills").write_text("a file", "utf-8")
        code, out = self.run_cli("--json")
        answer = json.loads(out)
        self.assertEqual((code, answer["ok"]), (1, False))
        self.assertEqual([item["status"] for item in answer["clients"]], ["failed", "installed"])

    def test_the_packages_hold_the_skill(self):
        root = Path(__file__).resolve().parents[2]
        if not (root / "scripts/release-paths.json").is_file():
            self.skipTest("only in the full repository")
        paths = json.loads((root / "scripts/release-paths.json").read_text("utf-8"))
        self.assertIn("skills", paths["paths"])
        self.assertIn('"skills"', (root / "cli/hatch_build.py").read_text("utf-8"))
        self.assertTrue((skill_install.source() / "waymark-browser/SKILL.md").is_file())


if __name__ == "__main__":
    unittest.main()
