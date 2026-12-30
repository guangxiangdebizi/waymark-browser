"""A start that no person made brings no window, and `waymark start` shows it to a person who looks for it (#338)."""
from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path, PureWindowsPath
from unittest.mock import patch

from waymark_browser import app, service
from waymark_browser.client import WaymarkError


class StartWindow(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        (self.home / "app" / "dist" / "app").mkdir(parents=True)
        (self.home / "app" / "dist" / "app" / "launcher.js").write_text("")
        clean = {key: value for key, value in os.environ.items() if key != "WAYMARK_ROLLOUT_BACKGROUND"}
        for patcher in (patch.dict(os.environ, {**clean, "WAYMARK_HOME": folder.name, "DISPLAY": ":0"}, clear=True), patch.object(app, "find_app_dir", return_value=self.home / "app"),
                        patch.object(app, "tool", return_value="node"), patch.object(app, "has_ddddocr", return_value=False), patch.object(app, "open_log", return_value=(subprocess.DEVNULL, False))):
            patcher.start()
            self.addCleanup(patcher.stop)
        clients, starts = patch.object(app, "Client"), patch.object(app.subprocess, "Popen")
        self.client, self.popen = clients.start().return_value, starts.start()
        self.addCleanup(clients.stop)
        self.addCleanup(starts.stop)
        self.client.url = "http://127.0.0.1:9590"
        self.client.headers = {}
        self.popen.return_value.poll.return_value = None
        self.popen.return_value.pid = 1

    def started_with(self, start):
        self.client.health.side_effect = [None, True]
        with patch("builtins.print"):
            start()
        return self.popen.call_args.kwargs["env"].get("WAYMARK_ROLLOUT_BACKGROUND")

    def test_the_start_after_sign_in_brings_no_window_and_a_person_gets_one(self):
        self.assertEqual(self.started_with(lambda: service.start_one({"port": 9590, "app_dir": str(self.home / "app")})), "1")
        self.assertIsNone(self.started_with(lambda: app.start(None, 9590, False, 1, None)))

    def said(self, terminal: bool, answer) -> tuple[str, list]:
        self.client.health.side_effect = [True]
        self.client.api.reset_mock(side_effect=True)
        self.client.api.side_effect = answer if isinstance(answer, Exception) else [answer]
        with patch("builtins.print") as printed, patch.object(app.sys, "stdout") as out:
            out.isatty.return_value = terminal
            self.assertEqual(app.start(None, 9590, False, 1, None), 0)
        self.popen.assert_not_called()
        return printed.call_args.args[0].splitlines()[0], [call.args for call in self.client.api.call_args_list]

    def test_started_again_in_a_terminal_it_shows_its_window(self):
        plain = "Waymark is already running at http://127.0.0.1:9590"
        self.assertEqual(self.said(True, {"ok": True, "window": True}), (f"{plain}. Its window is in front now.", [("window/show", {})]))
        self.assertEqual(self.client.headers, {"X-Waymark-Local-Settings": "1"}, "only a program of this computer may")
        self.assertEqual(self.said(True, {"ok": True, "window": False})[0], plain, "a server has none")
        self.assertEqual(self.said(True, WaymarkError("Cannot POST /api/window/show", code="ERROR"))[0], plain, "an older release does not know the question")
        self.assertEqual(self.said(False, {"ok": True, "window": True}), (plain, []), "an agent or a script only asks whether it runs")

    def test_the_port_of_an_instance_starts_that_instance(self):
        """#360: the default app came up on it, without any account, and stood in the way of the one that was meant."""
        own = self.home / "instances" / "9541"
        own.mkdir(parents=True)
        (own / "launch.cmd").write_text("")

        def started(*given, terminal=False, windows=True):
            self.client.health.side_effect = [None, True]
            shell = {"WAYMARK_URL": "http://127.0.0.1:9541", "WAYMARK_CONFIG": "mine.json", "NODE_OPTIONS": "--inspect", "AGENT_BROWSER_PORT": "1"}
            with patch.dict(os.environ, shell), patch.object(app, "IS_WINDOWS", windows), patch.object(app.subprocess, "CREATE_NEW_PROCESS_GROUP", 512, create=True), \
                    patch.object(service, "IS_WINDOWS", windows), patch.object(service, "version_at", return_value="1.0"), \
                    patch("builtins.print"), patch.object(app.sys, "stdout") as out:
                out.isatty.return_value = terminal
                self.assertEqual(app.start(*given), 0)
            env = self.popen.call_args.kwargs["env"]
            return PureWindowsPath(self.popen.call_args.args[0][-1]).name, {key: env[key] for key in ("WAYMARK_HOME", "WAYMARK_START_WINDOW", *shell) if key in env}
        home = {"WAYMARK_HOME": str(self.home)}
        self.assertEqual(started(None, 9541, False, 1, None), ("launch.cmd", home), "nothing of the caller's, and no window for an agent")
        self.assertEqual(self.popen.call_args.kwargs["cwd"], own)
        self.assertEqual(started(None, None, False, 1, "http://127.0.0.1:9541"), ("launch.cmd", home), "as the bridge of an MCP client asks for it")
        self.assertEqual(started(None, 9541, False, 1, None, terminal=True), ("launch.cmd", {**home, "WAYMARK_START_WINDOW": "front"}))
        self.assertFalse(app.state_file().exists(), "`waymark stop` still means the default app")
        with patch.object(app, "find_app_dir", return_value=None):
            self.assertEqual(started(None, 9541, False, 1, None)[0], "launch.cmd", "a computer may have instances only")
        for other in ((None, 9542, False, 1, None), (str(self.home / "app"), 9541, False, 1, None), (None, None, False, 1, None)):
            self.assertNotEqual(started(*other)[0], "launch.cmd", other)
        self.assertNotEqual(started(None, 9541, False, 1, None, windows=False)[0], "launch.cmd")
        (own / "launch.sh").write_text("")
        self.assertEqual(started(None, 9541, False, 1, None, windows=False)[0], "launch.sh")
        self.assertEqual(started(None, 9541, False, 1, None)[0], "launch.cmd")


if __name__ == "__main__":
    unittest.main()
