"""#427: simulated channel and cutovers. No host settings, downloads or real updates."""
from __future__ import annotations

from contextlib import nullcontext
from datetime import datetime, timezone
import http.client
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
import urllib.error

from waymark_browser import app_source, auto_update as update, update_feed as feed
from waymark_browser.cli import build_parser
from waymark_browser.instance_files import write


def published(tag="v1.2.3"):
    names = ["SHA256SUMS.txt", "build-manifest.json", f"waymark-{tag[1:]}.zip"]
    return dict(tag_name=tag, id=10, draft=False, prerelease=False,
                assets=[dict(name=name, id=n, state="uploaded") for n, name in enumerate(names, 1)])


class StableChannel(unittest.TestCase):
    def test_a_connection_that_ends_in_the_middle_of_an_answer_is_a_failed_download(self):
        """GitHub answers in chunks, and http.client has an error of its own for one that is cut off."""
        class Cut:
            headers = {}
            geturl = staticmethod(lambda: "https://api.github.com/")
            __enter__, __exit__ = lambda self: self, lambda *_: None

            def read(self, *_):
                raise http.client.IncompleteRead(b"")
        with patch("urllib.request.urlopen", return_value=Cut()):
            args = build_parser().parse_args(["update", "check"])
            self.assertEqual(update.run(args), ({"state": "blocked", "reason": "Cannot read the official stable channel. Check the connection and retry."}, 1))
            with self.assertRaisesRegex(app_source.Unreachable, "IncompleteRead"):
                app_source.download("main")

    def test_a_refusal_by_github_is_no_fault_of_the_connection(self):
        refused = urllib.error.HTTPError("https://api.github.com/", 403, "rate limit exceeded", {}, None)
        with patch("urllib.request.urlopen", side_effect=refused), self.assertRaisesRegex(feed.UpdateError, "HTTP 403.*ask again later"):
            feed.latest()

    def test_only_complete_public_stable_releases(self):
        self.assertEqual(feed.parse_release(published()).version, "1.2.3")
        for item in ({"draft": True}, {"prerelease": True}, {"assets": []}, {"assets": [{}]},
                     {"tag_name": "../main"}, {"tag_name": "v1.2.3-rc1"}, {"tag_name": "v01.2.3"}, {"id": False}):
            with self.subTest(item=item), self.assertRaises(feed.UpdateError):
                feed.parse_release({**published(), **item})

    def test_manifest_must_be_attested_before_archive_download(self):
        manifest = {"commit": "a" * 40}
        with patch.object(feed.verify, "fetch_manifest", return_value=manifest), \
                patch.object(feed.verify, "select_artifact", return_value={"name": "waymark-1.2.3.zip"}), \
                patch.object(feed.verify, "fetch_artifact") as archive, \
                patch.object(feed, "verifier", return_value="gh"), \
                patch.object(feed.subprocess, "run", return_value=Mock(returncode=1)) as verify:
            with self.assertRaises(feed.UpdateError):
                feed.download(feed.parse_release(published()), Path.cwd())
            archive.assert_not_called()
            args = verify.call_args.args[0]
            for token in (feed.verify.REPO, feed.verify.REPO + "/.github/workflows/release.yml", "a" * 40,
                          "refs/tags/v1.2.3", "--deny-self-hosted-runners"):
                self.assertIn(token, args)


class Refused(RuntimeError):
    """As staged_release has it."""


class UpdateCycle(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.policy = self.home / "updates/policy.json"
        self.policy.parent.mkdir()
        write(self.policy, {"schema": 1, "enabled": True})
        self.parser = build_parser()
        self.backend, self.stage, self.fleet = Mock(), Mock(), Mock()
        self.fleet.lock.side_effect = lambda home: nullcontext()
        self.version = feed.parse_release(published())
        self.latest = self.replace(feed, "latest", return_value=self.version)
        self.download = self.replace(feed, "download", return_value=self.home / "file")
        self.replace(update, "__version__", new="1.0.0")
        self.replace(update.timer, "WINDOWS", new=True)
        self.entry = self.replace(update.timer, "state", return_value="absent")
        self.stage.staged_release.Refused = Refused
        self.replace(update, "_engine", side_effect=lambda home: nullcontext((self.fleet, self.backend, self.stage)))
        self.backend.targets.side_effect = lambda *_: [self.ready(1), self.ready(2)]
        self.backend.activate.side_effect = lambda home, port, app, **kw: {"state": "updated", "port": port}

    def replace(self, obj, attr, **kwargs):
        context = patch.object(obj, attr, **kwargs)
        self.addCleanup(context.stop)
        return context.start()

    def ready(self, port):
        return {"port": port, "state": "ready", "app": "private/path"}

    def invoke(self, *args):
        return update.run(self.parser.parse_args(["update", *args, "--home", str(self.home), "--json"]))

    def tick(self):
        return self.invoke("run", "--scheduled")[0]

    def test_check_status_and_disabled_ticks_never_apply(self):
        self.assertTrue(self.invoke("check")[0]["newerThanCli"])
        self.latest.reset_mock()
        with patch.object(update.timer, "remove") as remove:
            self.assertEqual(self.invoke("disable")[1], 0)
            remove.assert_called_once_with(self.home)
        self.assertEqual(self.tick()["state"], "disabled")
        self.assertFalse(self.invoke("status")[0]["policy"]["enabled"])
        self.latest.assert_not_called()
        self.download.assert_not_called()

    def test_only_an_update_that_succeeded_tidies_up(self):
        """#482: what a person turned on is done while the lock is held, and never while a release is on hold."""
        after = self.fleet.old_copies.after_update
        self.invoke("run")
        after.assert_called_once_with(self.home)
        after.reset_mock()
        self.backend.targets.side_effect = lambda *_: [{"port": 1, "state": "current"}, {"port": 2, "state": "waiting"}]
        self.invoke("run")
        self.backend.targets.side_effect = lambda *_: [self.ready(1), self.ready(2)]
        self.backend.activate.side_effect = lambda home, port, app, **kw: {"state": "updated" if port == 1 else "failed", "port": port}
        self.assertEqual(self.invoke("run")[0]["state"], "held")
        self.invoke("run")
        after.assert_not_called()

    def test_status_says_when_no_check_can_run(self):
        self.assertRegex(self.invoke("status")[0]["note"], "no task.*update enable")
        self.entry.return_value = "stale"
        found = self.invoke("status")[0]
        self.assertFalse(found["registered"])
        self.assertRegex(found["note"], "the Python .* was removed.*update enable")
        self.entry.return_value = "present"
        found = self.invoke("status")[0]
        self.assertEqual((found["registered"], "note" in found), (True, False))
        write(self.policy, {"schema": 1, "enabled": False})
        self.entry.return_value = "absent"
        self.assertNotIn("note", self.invoke("status")[0])

    def test_a_retry_while_an_instance_is_busy_goes_on_by_itself_later(self):
        self.backend.activate.side_effect = lambda *a, **kw: {"state": "failed", "port": 1}
        self.assertEqual(self.tick()["state"], "held")
        self.backend.targets.side_effect = lambda *_: [{"port": 1, "state": "waiting"}, {"port": 2, "state": "blocked"}]
        self.assertEqual(self.tick()["state"], "held", "not without a word from the person")
        self.assertEqual(self.invoke("run", "--retry")[0]["state"], "blocked")
        self.backend.targets.side_effect = lambda *_: [self.ready(1)]
        self.backend.activate.side_effect = lambda home, port, app, **kw: {"state": "updated", "port": port}
        self.assertEqual(self.tick()["state"], "updated")

    def test_why_a_release_cannot_be_staged_is_said(self):
        self.stage.prepare.side_effect = Refused(f"{self.home / 'releases'}: No running release has matching dependencies for 1.2.3")
        reason = self.tick()["reason"]
        self.assertIn("matching dependencies", reason)
        self.assertNotIn(str(self.home.parent), reason)

    def register(self):
        root = self.home / "instances/1"
        root.mkdir(parents=True)
        (root / "config.json").touch()
        (root / "launch.cmd").touch()

    def test_enable_requires_a_registration_and_surfaces_coverage(self):
        self.backend.enroll_data.return_value = {"1": "root-pin"}
        manifest = {"commit": "a" * 40}
        with patch.object(feed.shutil, "which", side_effect=lambda command: command), \
                patch.object(feed.subprocess, "run", return_value=Mock(returncode=0)) as gh, \
                patch.object(feed.verify, "fetch_manifest", return_value=manifest), \
                patch.object(feed.verify, "select_artifact", return_value={"name": "waymark-1.2.3.zip"}), \
                patch.object(feed.verify, "fetch_artifact") as archive, patch.object(update.timer, "install") as install:
            self.assertEqual(self.invoke("enable")[1], 1)
            install.assert_not_called()
            gh.assert_not_called()
            self.register()
            result, code = self.invoke("enable", "--hours", "12", "--include-data", "1")
            self.assertEqual(code, 0)
            auth, verify = gh.call_args_list
            self.assertEqual(auth.args[0][1:], ["auth", "status", "--active", "--hostname", "github.com"])
            self.assertEqual(verify.args[0][1:3], ["attestation", "verify"])
            self.assertIn("refs/tags/v1.2.3", verify.args[0])
            for call in gh.call_args_list:
                for stream in ("stdin", "stdout", "stderr"):
                    self.assertEqual(call.kwargs[stream], subprocess.DEVNULL)
                self.assertEqual(call.kwargs["env"]["GH_PROMPT_DISABLED"], "1")
            archive.assert_not_called()
            self.assertEqual(result["externalPorts"], ["1"])
            install.assert_called_once_with(self.home, 12)
            self.assertNotIn("private/path", json.dumps(result))
            self.assertEqual(update._read(self.policy)["external"]["1"], "root-pin")

    def test_preflight_failure_never_installs_or_replaces_policy(self):
        self.register()
        self.backend.enroll_data.return_value = {}
        before = self.policy.read_bytes()
        failed = Mock(returncode=1, stderr="private diagnostics")
        with patch.object(update.timer, "install") as install, \
                patch.object(feed.verify, "fetch_manifest", return_value={"commit": "a" * 40}), \
                patch.object(feed.verify, "select_artifact", return_value={"name": "waymark-1.2.3.zip"}):
            for missing, responses, reason in (
                ("gh", [], "Install GitHub CLI"),
                ("node", [], "Node.js"),
                (None, [failed], "gh auth login"),
                (None, [subprocess.TimeoutExpired("private", 1)], "GitHub CLI"),
                (None, [Mock(returncode=0), failed], "attestation"),
            ):
                with self.subTest(reason=reason), \
                        patch.object(feed.shutil, "which", side_effect=lambda name: None if name == missing else name), \
                        patch.object(feed.subprocess, "run", side_effect=responses):
                    result, code = self.invoke("enable")
                    self.assertEqual((code, result["state"]), (1, "blocked"))
                    self.assertIn(reason, result["reason"])
                    self.assertNotIn("private", json.dumps(result))
                    install.assert_not_called()
                    self.backend.enroll_data.assert_not_called()
                    self.assertEqual(self.policy.read_bytes(), before)

    def test_busy_catches_up_then_next_release_is_adopted(self):
        self.backend.targets.side_effect = [
            [self.ready(1), {"port": 2, "state": "waiting"}],
            [{"port": 1, "state": "current"}, self.ready(2)],
            [self.ready(1), self.ready(2)]]
        self.assertEqual(self.tick()["state"], "waiting")
        self.assertEqual(self.tick()["state"], "updated")
        self.latest.return_value = feed.parse_release(published("v1.2.4"))
        self.assertEqual(self.tick()["latest"], "1.2.4")
        self.assertEqual([c.args[1] for c in self.backend.activate.call_args_list], [1, 2, 1, 2])
        self.assertNotIn("private/path", (self.home / "updates/status.json").read_text())

    def test_since_when_an_instance_waits_is_kept_until_it_is_updated(self):
        """#475: `waiting` at every check looked the same after a day and after a month."""
        busy = {"port": 2, "state": "waiting"}
        self.backend.targets.side_effect = lambda *_: [{"port": 1, "state": "current"}, dict(busy)]
        moments = self.replace(update, "_time", return_value="2026-12-01T00:00:00+00:00")
        self.assertEqual(self.tick()["waiting"], {"2": "2026-12-01T00:00:00+00:00"})
        moments.return_value = "2026-12-02T00:00:00+00:00"
        self.latest.side_effect = feed.UpdateError("Offline")
        self.assertEqual(self.tick()["waiting"], {"2": "2026-12-01T00:00:00+00:00"}, "a check without an answer changes nothing")
        self.latest.side_effect = None
        self.assertEqual(self.tick()["waiting"], {"2": "2026-12-01T00:00:00+00:00"})
        self.assertIsNone(update.left_behind(self.home / "elsewhere"))
        self.assertRegex(update.left_behind(self.home), r"1\.2\.3 waits.*2 for \d+ days.*waymark update run")
        moments.return_value = datetime.now(timezone.utc).isoformat()
        self.backend.targets.side_effect = lambda *_: [{"port": 1, "state": "current"}, self.ready(2)]
        self.assertEqual(self.tick()["waiting"], {})
        self.backend.targets.side_effect = lambda *_: [dict(busy)]
        self.tick()
        self.assertIsNone(update.left_behind(self.home), "a week is not over")
        write(self.policy, {"schema": 1, "enabled": False})
        self.assertIsNone(update.left_behind(self.home))

    def test_withdrawn_release_or_disablement_prevents_switch(self):
        self.latest.side_effect = [self.version, feed.parse_release(published("v1.2.4"))]
        self.assertEqual(self.tick()["state"], "waiting")
        self.latest.side_effect = None
        self.stage.prepare.side_effect = lambda *_: write(self.policy, {"schema": 1, "enabled": False})
        self.assertEqual(self.tick()["state"], "disabled")
        self.backend.activate.assert_not_called()

    def test_offline_or_failed_staging_is_retryable_without_leaking_logs(self):
        self.latest.side_effect = feed.UpdateError("Offline")
        self.assertEqual(self.tick()["state"], "blocked")
        self.latest.side_effect = None
        self.stage.prepare.side_effect = RuntimeError("sensitive user data")
        record = self.tick()
        self.assertNotIn("sensitive", json.dumps(record))
        self.assertEqual(record["state"], "blocked")
        self.backend.activate.assert_not_called()
        self.stage.prepare.side_effect = None
        self.assertEqual(self.tick()["state"], "updated")

    def test_crash_marker_and_failed_cutover_do_not_restart_the_fleet(self):
        self.backend.activate.side_effect = KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt):
            self.tick()
        held = self.tick()
        self.assertEqual((held["state"], held["port"]), ("held", 1))
        self.assertEqual(self.backend.activate.call_count, 1)
        self.backend.activate.side_effect = lambda *a, **kw: {"state": "failed", "port": 1}
        self.assertEqual(self.invoke("run", "--retry")[1], 1)
        self.assertEqual(self.tick()["rows"][0]["state"], "failed")
        self.assertEqual(self.backend.activate.call_count, 2)
        self.assertEqual(self.invoke("run", "--scheduled", "--retry")[1], 1)

    def test_lock_refusal_or_newer_cli_is_a_noop(self):
        self.fleet.lock.side_effect = OSError
        self.assertEqual(self.tick()["state"], "waiting")
        self.latest.assert_not_called()
        self.fleet.lock.side_effect = lambda *_: nullcontext()
        self.latest.return_value = feed.parse_release(published("v0.9.0"))
        self.assertEqual(self.tick()["state"], "blocked")
        self.backend.targets.assert_not_called()
        self.download.assert_not_called()
