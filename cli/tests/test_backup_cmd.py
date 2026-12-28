import io
import json
import os
import tempfile
import unittest
import zipfile
from unittest.mock import Mock, patch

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
        client, emit = Mock(), Mock()
        client.health.return_value = False
        done = Mock(stdout='{"error": "Waymark is running", "code": "USAGE"}', stderr="")
        with patch.object(backup_cmd.app, "find_app_dir", return_value="/app"), patch.object(backup_cmd.app, "tool", return_value="node"), \
                patch("subprocess.run", return_value=done) as run, patch("sys.stdin", io.StringIO("twelve chars pass\n")):
            code = backup_cmd.run_backup_cmd(client, self.args("backup", "/tmp/y.zip", "--portable"), emit)
        self.assertEqual(code, 1)
        command, options = run.call_args[0][0], run.call_args[1]
        self.assertNotIn("twelve chars pass", " ".join(command))
        self.assertEqual((options["cwd"], options["input"]), ("/app", "twelve chars pass\n"))


if __name__ == "__main__":
    unittest.main()
