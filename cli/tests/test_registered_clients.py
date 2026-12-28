"""The updaters say, when they move new work to another port, which clients are still registered at the old one (#49)."""
from __future__ import annotations

import json
import os
import shutil
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from waymark_browser import routing

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts"
if not SCRIPTS.is_dir():
    raise unittest.SkipTest("deployment tests require the full repository, not just a Python sdist")
sys.path.insert(0, str(SCRIPTS))
import registered_clients  # noqa: E402
import rollout_windows as rollout  # noqa: E402


class RegisteredClients(unittest.TestCase):
    def setUp(self):
        self.user = Path(tempfile.mkdtemp(prefix="wm-registered-")).resolve() / "user"
        self.addCleanup(shutil.rmtree, self.user.parent, True)
        self.home = self.user / ".waymark"
        self.home.mkdir(parents=True)
        (self.user / ".cursor").mkdir()
        self.register(9510)

    def register(self, port: int) -> None:
        (self.user / ".cursor" / "mcp.json").write_text(json.dumps({"mcpServers": {"waymark": {"url": f"http://127.0.0.1:{port}/mcp"}}}))

    def test_only_the_files_of_the_user_whose_waymark_it_is(self):
        self.assertEqual(registered_clients.at(self.home, 9510), "cursor (waymark)")
        self.assertIsNone(registered_clients.at(self.home, 9511))
        elsewhere = self.user / "waymark-home"
        elsewhere.mkdir()
        self.assertIsNone(registered_clients.at(elsewhere, 9510), "a folder of its own is nobody's setup")
        # An administrator's own CODEX_HOME says nothing about the account they work for.
        admin = self.user.parent / "admin" / "codex"
        admin.mkdir(parents=True)
        (admin / "config.toml").write_text('[mcp_servers.waymark]\nurl = "http://127.0.0.1:9510/mcp"\n')
        with patch.dict(os.environ, {"CODEX_HOME": str(admin)}), patch.object(Path, "home", return_value=self.user):
            self.assertEqual(registered_clients.at(self.home, 9510), "cursor (waymark)")

    def test_a_port_where_nobody_answers_is_named(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            dead = probe.getsockname()[1]
        self.register(dead)
        [line] = registered_clients.stranded(self.home)
        self.assertIn(f"cursor (waymark) registered at {dead}, where no Waymark answers", line)
        self.assertIn(f"waymark clients repair --from {dead} --to PORT", line)

    def release(self) -> rollout.Release:
        job = rollout.Release(SimpleNamespace(port=9600, version="0.37.0", sha256="b" * 64, commit="a" * 40, mode="server"))
        job.home, job.install, job.app = self.home, self.home / "install.json", self.home / "releases" / "new"
        job.app.mkdir(parents=True)
        job.manifest["app_dir"] = str(job.app)
        self.old = {"port": 9510, "app_dir": str(self.home / "releases" / "old")}
        (self.home / "releases" / "old").mkdir()
        rollout.write(job.app / "deployment.json", {"new": job.manifest, "old": self.old, "mode": "server", "version": "0.37.0"})
        job.record = job.app / "deployment.json"
        rollout.write(job.install, self.old)
        routing.promote(self.home, 9510)
        return job

    def test_admitting_and_rolling_back_name_the_clients_and_the_command(self):
        job = self.release()
        pointer = self.user / "__init__.py"
        pointer.write_text("")
        info = {"pid": 7, "tools": 2, "version": "0.37.0", "port": 9600}
        with patch.object(job, "check", return_value=info), patch.object(job, "identity", return_value=(7, "x")), patch.object(job, "writable_cli", return_value=pointer), \
             patch.object(job, "_install_release_cli"), patch("waymark_browser.win_shim.ensure_waymark_command", return_value=("waymark", False)), \
             patch.object(rollout, "run", side_effect=["0.37.0", "waymark-browser 0.37.0"]):
            result = job.admit()
        self.assertEqual(result["clients"], "cursor (waymark) still registered at 9510. To move them: waymark clients repair --from 9510 --to 9600, then restart them")
        self.register(9600)
        with patch.object(rollout, "get", return_value={"appDir": self.old["app_dir"]}):
            back = job.rollback()
        self.assertEqual(back["port"], 9510)
        self.assertIn("waymark clients repair --from 9600 --to 9510", back["clients"])
        self.assertIn('"http://127.0.0.1:9600/mcp"', (self.user / ".cursor" / "mcp.json").read_text(), "told, not changed")


    def test_a_new_release_that_does_not_start_or_is_not_there_changes_no_route(self):
        """#49: failed builds, wrong listeners and startup timeouts leave the existing routing as it is."""
        job = self.release()
        rollout.write(job.app / "package.json", {"version": "0.37.0"})
        before = {path: path.read_bytes() for path in (job.install, self.home / "rollout.sqlite")}
        good = {"ok": True, "pid": 7, "version": "0.37.0", "appDir": str(job.app), "startedAt": "2099-01-01T00:00:00Z"}
        answers = {"nobody": ConnectionRefusedError(), "another release": {**good, "version": "0.36.0"}, "another folder": {**good, "appDir": str(self.home)},
                   "one that was there before": {**good, "startedAt": "2020-01-01T00:00:00Z"}}
        for name, answer in answers.items():
            with self.subTest(name), patch.object(job, "preflight", return_value=self.old), patch.object(rollout, "get", side_effect=lambda *_: (_ for _ in ()).throw(answer) if isinstance(answer, Exception) else answer), \
                 self.assertRaisesRegex(RuntimeError, "did not become healthy"):
                job.start(timeout_s=0, poll_interval=0, launcher=lambda *a, **k: "breakaway")
            with self.subTest(name + ", admit"), patch.object(rollout, "get", side_effect=lambda *_: (_ for _ in ()).throw(answer) if isinstance(answer, Exception) else answer), \
                 self.assertRaises((OSError, RuntimeError)):
                job.admit()
        self.assertEqual({path: path.read_bytes() for path in before}, before)
        self.assertEqual(routing.choose(self.home / "rollout.sqlite", "new", False), 9510)


if __name__ == "__main__":
    unittest.main()
