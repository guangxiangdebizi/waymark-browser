import json
import os
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from waymark_browser import cli, service


class ProjectInstances(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home, self.data = self.root / 'home', self.root / 'my project'
        env = patch.dict(os.environ, WAYMARK_HOME=str(self.home))
        env.start()
        self.addCleanup(env.stop)
        self.release = self.root / 'release'
        (self.release / 'dist').mkdir(parents=True)
        (self.release / 'dist/index.js').touch()
        finder = patch('waymark_browser.app.find_app_dir', return_value=self.release)
        finder.start()
        self.addCleanup(finder.stop)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        self.folder = self.home / 'instances' / str(self.port)
        self.start = ['start', '--port', str(self.port), '--headless']

    def run_cli(self, args):
        with patch('waymark_browser.app.start', return_value=0) as start:
            self.assertEqual(cli.main(args), 0)
            return start

    def test_create_register_repeat_and_forget(self):
        args = [*self.start, '--new', '--data', str(self.data), '--name', 'Research']
        self.run_cli(args).assert_called_once()
        own = self.folder / 'config.json'
        before = own.read_bytes()
        config = json.loads(before)
        self.assertTrue(config['browser']['headless'])
        self.assertEqual(Path(config['browser']['userDataDir']).parent, self.data)
        self.assertEqual(config['server']['port'], self.port)
        script = service.launch_script(self.port)
        self.assertIn('index.js', script.read_text(encoding='utf-8'))
        self.assertEqual(service.known(), [{'port': self.port}])
        self.assertIn(self.port, service.status(version=lambda port: None)['available'])
        self.run_cli(args)
        self.assertEqual(before, own.read_bytes())
        self.data.mkdir(exist_ok=True)
        (self.data / 'keep').touch()
        self.run_cli(['forget', '--port', str(self.port)])
        self.assertTrue((self.data / 'keep').exists())
        self.assertFalse(own.exists() or script.exists())
        self.assertEqual(service.known(), [])

    def test_adopt_preserves_custom_paths_and_refuses_other_data(self):
        self.data.mkdir()
        old = self.data / 'settings-input.json'
        old.write_text(json.dumps({'server': {'port': self.port}, 'browser': {'userDataDir': './custom'}, 'extra': 3}))
        self.run_cli([*self.start, '--adopt', str(old)])
        own = self.folder / 'config.json'
        before = own.read_bytes()
        self.assertEqual(json.loads(before)['browser']['userDataDir'], str(self.data / 'custom'))
        self.assertEqual(json.loads(before)['extra'], 3)
        self.assertNotIn('headless', json.loads(old.read_bytes())['browser'])
        self.assertNotEqual(cli.main([*self.start, '--new', '--data', str(self.root / 'other')]), 0)
        self.assertEqual(before, own.read_bytes())
        self.assertFalse((self.root / 'other').exists())

    def test_foreign_listener_writes_nothing(self):
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', self.port))
            sock.listen()
            self.assertNotEqual(cli.main([*self.start, '--new']), 0)
        self.assertFalse(self.home.exists())

    def test_another_listener_after_registration_is_not_started_over(self):
        args = [*self.start, '--new']
        self.run_cli(args)
        with socket.socket() as sock, patch('waymark_browser.project_instances.Client') as client, patch('waymark_browser.app.start') as start:
            sock.bind(('127.0.0.1', self.port))
            sock.listen()
            client.return_value.api.return_value = {"ok": True, "userDataDir": str(self.root / "different")}
            self.assertNotEqual(cli.main(args), 0)
            start.assert_not_called()

    def test_posix_start_uses_registered_config(self):
        with patch.object(service, "IS_WINDOWS", False):
            self.run_cli([*self.start, "--new"])
            self.assertEqual(service.known(), [{"port": self.port}])
            script = service.launch_script(self.port)
            self.assertIn(str(self.folder / "config.json"), script.read_text(encoding="utf-8"))
            self.assertEqual(service.command_of(script), ["/bin/sh", str(script)])

    def test_installed_target_tracks_updates_and_refuses_port_drift(self):
        from waymark_browser import installed_apps
        self.data.mkdir()
        (self.root / "install.ini").touch()
        file = self.data / "config.json"
        file.write_text(json.dumps({"server": {"port": self.port}}))
        def release(version):
            here = self.root / version
            for rel in ("node_modules/electron/dist/electron.exe", "dist/app/electron-main.js"):
                (here / rel).parent.mkdir(parents=True)
                (here / rel).touch()
            return here, self.data
        with patch.object(service, "IS_WINDOWS", True), patch.object(installed_apps, "names", return_value=["Copy"]), \
                patch.object(installed_apps, "folders", return_value=release("old")) as folders:
            target, = service.known()
            self.assertEqual(target, {"port": self.port, "installed": "Copy"})
            folders.return_value = release("new")
            with patch.object(service.subprocess, "Popen") as launch, patch.object(service, "version_at", return_value="current"):
                service.start_one(target)
                self.assertEqual(launch.call_args.kwargs["cwd"], self.root / "new")
                self.assertIn("--waymark-data=" + str(self.data), launch.call_args.args[0])
            file.write_text(json.dumps({"server": {"port": self.port + 1}}))
            with self.assertRaises(service.WaymarkError):
                installed_apps.launch(target)
