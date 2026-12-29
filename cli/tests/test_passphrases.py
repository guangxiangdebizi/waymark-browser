"""A passphrase in any language is the same one typed, piped in, over HTTP and on the next computer."""
from __future__ import annotations

import io
import json
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from waymark_browser import passphrases  # noqa: E402
from waymark_browser.cli import build_parser  # noqa: E402
from waymark_browser.client import WaymarkError  # noqa: E402
from waymark_browser.commands import backup_cmd, sync_cmd  # noqa: E402

WORDS = "Grüße aus Köln 2026"
TYPED = WORDS.encode("cp1252").decode("utf-8", "replace")  # what a stopped Waymark of 0.41 got on a Windows with this code page
PIPED = WORDS.encode().decode("cp1252")
# Stands in for `node dist/browser/backup/cli.js`: what it hears and says is UTF-8, as with Node.js.
PROGRAM = """import json, sys
words = sys.stdin.buffer.read().decode('utf-8').rstrip('\\r\\n')
sys.stdout.buffer.write(json.dumps({'heard': words, 'place': 'C:/Users/Jörg/數據'}, ensure_ascii=False).encode('utf-8'))
"""


def pipe(data: bytes):
    return patch("sys.stdin", io.TextIOWrapper(io.BytesIO(data), encoding="cp1252"))


class PassphraseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)

    def backup(self) -> str:
        file = self.folder / "b.zip"
        with zipfile.ZipFile(file, "w") as archive:
            archive.writestr("waymark-backup.manifest", json.dumps({"mode": "portable"}))
        return str(file)

    def test_a_stopped_waymark_gets_it_as_it_was_typed_and_is_understood(self):
        program = self.folder / "dist" / "browser" / "backup" / "cli.js"
        program.parent.mkdir(parents=True)
        program.write_text(PROGRAM, encoding="utf-8")
        with patch.object(backup_cmd.app, "find_app_dir", return_value=str(self.folder)), patch.object(backup_cmd.app, "tool", return_value=sys.executable), patch.dict(os.environ, {"WAYMARK_HOME": str(self.folder)}):
            for words in (WORDS, "我的备份口令一二三四五六"):
                answer = backup_cmd.stopped_instance(SimpleNamespace(app_dir=None), "http://127.0.0.1:9510", "restore", "b.zip", [], words)
                self.assertEqual(answer, {"heard": words, "place": "C:/Users/Jörg/數據"})

    def test_what_a_script_pipes_in_is_utf8_whatever_the_code_page(self):
        with pipe(f"share password\n{WORDS}\r\n".encode()):
            self.assertEqual([passphrases.ask("Password"), passphrases.ask("Passphrase")], ["share password", WORDS])
        with pipe(WORDS.encode("cp1252")), self.assertRaises(SystemExit) as stop:
            passphrases.ask("Passphrase")
        self.assertIn("not UTF-8", str(stop.exception))
        self.assertNotIn("Gr", str(stop.exception))

    def test_what_an_earlier_release_locked_with_garbled_words_still_opens(self):
        refused = {"error": "The passphrase is wrong", "code": "USAGE", "reason": "restore-refused"}
        client, args = Mock(), build_parser().parse_args(["restore", self.backup()])
        client.health.return_value = False
        for lock, tried in ((WORDS, [WORDS]), (TYPED, [WORDS, TYPED]), (PIPED, [WORDS, TYPED, PIPED]), ("another one", [WORDS, TYPED, PIPED])):
            heard, said = [], []

            def stopped(_args, url, _action, _target, _flags, words, lock=lock, heard=heard):
                heard.append(words)
                return {"restored": 3} if words == lock else {**refused, "try": len(heard)}
            with patch.object(passphrases.locale, "getpreferredencoding", return_value="cp1252"), patch.object(backup_cmd, "stopped_instance", stopped), pipe(WORDS.encode()):
                code = backup_cmd.run_backup_cmd(client, args, lambda value, _json, said=said: said.append(value))
            self.assertEqual(heard, tried)
            self.assertEqual((code, said), (1, [{**refused, "try": 1}]) if lock == "another one" else (0, [{"restored": 3}]))

    def test_only_a_passphrase_that_does_not_fit_is_tried_in_another_spelling(self):
        tried = []

        def attempt(words, reason="sync-passphrase"):
            tried.append(words)
            raise WaymarkError(f"refused {len(tried)}", code="USAGE", data={"reason": reason})
        with patch.object(passphrases.locale, "getpreferredencoding", return_value="cp1252"):
            for words, reason in ((WORDS, "sync-folder"), ("Grüße", "sync-passphrase"), ("twelve chars pass", "sync-passphrase"), (None, "sync-passphrase")):
                tried.clear()
                with self.assertRaisesRegex(WaymarkError, "refused 1"):
                    passphrases.unlock(words, lambda secret, reason=reason: attempt(secret, reason), "sync-passphrase")
                self.assertEqual(tried, [words], "too short, it is longer when garbled, and would lock a new folder")

    def test_sync_opens_a_folder_that_was_set_up_with_garbled_words(self):
        client = Mock(headers={})

        def answer(_path, body):
            if body["passphrase"] != PIPED:
                raise WaymarkError("This passphrase does not open what is there.", code="USAGE", data={"reason": "sync-passphrase"})
            return {"where": "there", "text": "up to date"}
        client.api.side_effect = answer
        with patch.object(passphrases.locale, "getpreferredencoding", return_value="cp1252"), pipe(WORDS.encode()):
            sync_cmd.run_sync_cmd(client, build_parser().parse_args(["sync", "enable", "shop", "--folder", str(self.folder)]), False, Mock())
        self.assertEqual([call[0][1]["passphrase"] for call in client.api.call_args_list], [WORDS, TYPED, PIPED])


if __name__ == "__main__":
    unittest.main()
