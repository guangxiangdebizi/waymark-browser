import io
import json
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

from waymark_browser import instance_files
from waymark_browser.cli import build_parser
from waymark_browser.commands import backup_cmd


class BackupCommandTests(unittest.TestCase):
    """#116: waymark backup and restore."""

    def args(self, *argv):
        return build_parser().parse_args(list(argv))

    def test_a_running_waymark_writes_the_backup_itself(self):
        client, emit = Mock(), Mock()
        client.health.return_value = True
        client.api.return_value = {"file": "/x.zip", "entries": 3}
        with patch("sys.stdin", io.StringIO("twelve chars pass\n")):
            code = backup_cmd.run_backup_cmd(client, self.args("backup", "/tmp/x.zip", "--portable"), emit)
        self.assertEqual(code, 0)
        name, body = client.api.call_args[0]
        self.assertEqual((name, body["passphrase"]), ("backup", "twelve chars pass"))
        self.assertGreater(client.timeout, 3600, "some GB take longer than any other call")

    def test_restore_waits_for_a_stop_unless_it_is_a_dry_run(self):
        folder = tempfile.mkdtemp()
        file = os.path.join(folder, "b.zip")
        with zipfile.ZipFile(file, "w") as archive:
            archive.writestr("waymark-backup.manifest", json.dumps({"mode": "local"}))
        client, emit = Mock(), Mock()
        client.health.return_value = True
        with self.assertRaises(SystemExit):
            backup_cmd.run_backup_cmd(client, self.args("restore", file), emit)
        client.api.return_value = {"dryRun": True}
        self.assertEqual(backup_cmd.run_backup_cmd(client, self.args("restore", file, "--dry-run"), emit), 0)
        self.assertEqual(client.api.call_args[0][1], {"file": file, "dryRun": True})

    def test_a_stopped_waymark_is_run_in_its_folder_with_the_passphrase_on_stdin(self):
        client, emit = Mock(url="http://127.0.0.1:9510"), Mock()
        client.health.return_value = False
        done = Mock(stdout='{"error": "Waymark is running", "code": "USAGE"}', stderr="")
        with patch.object(backup_cmd.app, "find_app_dir", return_value="/app"), patch.object(backup_cmd.app, "tool", return_value="node"), \
                patch("subprocess.run", return_value=done) as run, patch("sys.stdin", io.StringIO("twelve chars pass\n")):
            code = backup_cmd.run_backup_cmd(client, self.args("backup", "/tmp/y.zip", "--portable"), emit)
        self.assertEqual(code, 1)
        command, options = run.call_args[0][0], run.call_args[1]
        self.assertNotIn("twelve chars pass", " ".join(command))
        self.assertEqual((options["cwd"], options["input"]), ("/app", "twelve chars pass\n"))
        self.assertNotIn("WAYMARK_CONFIG", options["env"])
        self.assertEqual((options["encoding"], options.get("timeout")), ("utf-8", None), "some GB take their time")

    def test_a_passphrase_goes_over_as_it_was_typed_and_an_older_backup_still_opens(self):
        client, answers = Mock(url="http://127.0.0.1:9510"), []
        client.health.return_value = None

        def node(command, **options):
            answers.append(options["input"])
            wrong = options["input"] != expected
            return Mock(stdout=(json.dumps({"error": "The passphrase is wrong, or the backup was changed since it was made.", "reason": "restore-refused"} if wrong else {"file": "C:/Users/张三/b.zip"}, ensure_ascii=False)), stderr="")

        words = "十二个字的口令放在这里啊\n"
        with patch.object(backup_cmd.app, "find_app_dir", return_value="/app"), patch.object(backup_cmd.app, "tool", return_value="node"), \
                patch.object(backup_cmd, "_portable", return_value=True), patch("locale.getpreferredencoding", return_value="gbk"), patch("subprocess.run", side_effect=node):
            for expected, tries in ((words, 1), (words.encode("gbk").decode("utf-8", "replace"), 2)):
                answers.clear()
                emit = Mock()
                with patch("sys.stdin", io.StringIO(words)):
                    self.assertEqual(backup_cmd.run_backup_cmd(client, self.args("restore", __file__), emit), 0)
                self.assertEqual((len(answers), answers[0]), (tries, words))
                self.assertEqual(emit.call_args[0][0]["file"], "C:/Users/张三/b.zip")

    def stopped(self, home, url, *argv, **environment):
        """What is run for a Waymark that is stopped, as (folder, configuration)."""
        client = Mock(url=url)
        client.health.return_value = None
        environment = {"WAYMARK_HOME": str(home), **environment}
        with patch.dict(os.environ, environment), patch.object(backup_cmd.app, "tool", return_value="node"), \
                patch.object(backup_cmd.app, "find_app_dir", side_effect=lambda explicit=None: Path(explicit or home / "app")), \
                patch("subprocess.run", return_value=Mock(stdout="{}", stderr="")) as run:
            os.environ.pop("WAYMARK_CONFIG", None) if "WAYMARK_CONFIG" not in environment else None
            backup_cmd.run_backup_cmd(client, self.args(*argv), Mock())
        return str(run.call_args[1]["cwd"]), run.call_args[1]["env"].get("WAYMARK_CONFIG")

    def test_a_stopped_waymark_with_a_configuration_of_its_own_is_that_one_and_not_the_one_in_the_app_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            home, file = Path(folder).resolve(), str(Path(folder) / "b.zip")
            release, own = home / "releases" / "R 1%", home / "instances" / "9563"
            (release / "dist/browser/backup").mkdir(parents=True)
            (release / "dist/browser/backup/cli.js").write_text("")
            own.mkdir(parents=True)
            instance_files.write(own / "config.json", {"server": {"port": 9563}})
            if os.name == "nt":
                instance_files.write_launch_script(release, "electron.exe", "main.js", {}, own / "startup.log", own / "launch.cmd")
            else:
                (own / "launch.sh").write_text(f"#!/bin/sh\nset -e\ncd '{release}'\nexec x\n")
            here = "http://127.0.0.1:9563"
            for words in (("backup", file), ("restore", __file__)):
                self.assertEqual(self.stopped(home, here, *words), (str(release), str(own / "config.json")), words)
            self.assertEqual(self.stopped(home, here, "backup", file, "--app-dir", "/other"), (str(Path("/other")), str(own / "config.json")))
            self.assertEqual(self.stopped(home, here, "backup", file, WAYMARK_CONFIG="mine.json")[1], "mine.json", "what the caller says counts")
            # The Waymark that `waymark start` runs has none, and takes what is in the app folder.
            instance_files.write(home / "app.json", {"url": "http://127.0.0.1:9700", "app_dir": str(home / "app")})
            for url in ("http://127.0.0.1:9510", "http://127.0.0.1:9700"):
                self.assertEqual(self.stopped(home, url, "backup", file), (str(home / "app"), None))
            # Nothing is taken from or written to another one instead.
            for url, reason in (("http://127.0.0.1:9999", "port 9999"), ("http://nas.example:9510", "own computer")):
                with self.assertRaises(SystemExit) as refused:
                    self.stopped(home, url, "backup", file)
                self.assertIn(reason, str(refused.exception))


if __name__ == "__main__":
    unittest.main()
