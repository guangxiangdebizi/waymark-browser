"""Clients registered at a port where no Waymark answers (#49): found in every file Waymark or a person writes them to, told
with the command that repairs it, and changed by that command alone, one value per entry."""
from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import socket
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from waymark_browser import app, cli, config_text, endpoints, instances, registrations


def server(health: dict):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            body = json.dumps(health if self.path == "/health" else {}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    listener = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=listener.serve_forever, args=(0.02,), daemon=True).start()
    return listener


class Home(unittest.TestCase):
    """A home folder of its own with stand-ins for every client's file, and one Waymark set up on another port than 9510."""

    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="wm-clients-")).resolve()
        self.addCleanup(shutil.rmtree, self.home, True)
        self.live = self.waymark("0.36.0")
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.dead = probe.getsockname()[1]
        self.instance(self.live)
        self.project, self.other = self.home / "work" / "a", self.home / "work" / "b"
        (self.project / "src" / "deep").mkdir(parents=True)
        self.other.mkdir()
        kept = {key: value for key, value in os.environ.items() if key not in ("WAYMARK_HOME", "WAYMARK_URL", "WAYMARK_APP_DIR", "CODEX_HOME", "COPILOT_HOME", "XDG_CONFIG_HOME")}
        kept["WAYMARK_URL"] = f"http://127.0.0.1:{self.live}"  # so that a real one at 9510 does not matter here
        for item in (patch.dict(os.environ, {**kept, "APPDATA": str(self.home / "AppData")}, clear=True), patch.object(Path, "home", return_value=self.home), patch.object(Path, "cwd", return_value=self.project / "src" / "deep")):
            item.start()
            self.addCleanup(item.stop)

    def waymark(self, version: str, **more) -> int:
        listener = server({"ok": True, "mcp": "/mcp", "version": version, "pid": len(version), "startedAt": version, **more})
        self.addCleanup(listener.server_close)
        self.addCleanup(listener.shutdown)
        return listener.server_port

    def instance(self, port: int) -> None:
        folder = self.home / ".waymark" / "instances" / str(port)
        folder.mkdir(parents=True)
        (folder / "config.json").write_text(json.dumps({"server": {"port": port}}))

    def put(self, name: str, text: str | dict) -> Path:
        path = self.home / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes((text if isinstance(text, str) else json.dumps(text, indent=2)).encode("utf-8"))
        return path

    def url(self, port: int, query: str = "") -> str:
        return f"http://127.0.0.1:{port}/mcp{query}"

    def all_clients(self) -> dict[str, Path]:
        dead = self.url(self.dead)
        settings = {"win32": "AppData", "darwin": "Library/Application Support"}.get(registrations.sys.platform, ".config")
        return {
            "claude": self.put(".claude.json", {
                "mcpServers": {"waymark": {"type": "http", "url": dead + "?profile=extended", "headers": {"Authorization": "Bearer SECRET-1"}}, "figma": {"type": "http", "url": "http://127.0.0.1:3845/mcp"}},
                "projects": {str(self.other): {"history": [{"display": dead}], "mcpServers": {"browser": {"type": "http", "url": "http://localhost:9510/mcp"}, "shop": {"command": "shop-mcp", "args": ["--key", "SECRET-2"]}}}},
            }),
            "codex": self.put(".codex/config.toml", f'# {dead}\r\nmodel = "m"\r\n\r\n[mcp_servers.waymark]\r\nurl = "{dead}" # mine\r\n\r\n[mcp_servers.docs]\r\ncommand = "docs"\r\nenv = {{ TOKEN = "SECRET-3" }}\r\n'),
            "cursor": self.put(".cursor/mcp.json", '\ufeff{\n  // servers\n  "mcpServers": {\n    "waymark": { "url": "%s" }, // here\n  },\n}\n' % dead),
            "vscode": self.put(f"{settings}/Code/User/mcp.json", {"servers": {"waymark": {"type": "http", "url": dead}}}),
            "workbuddy": self.put(".workbuddy/mcp.json", {"mcpServers": {"waymark": {"command": "waymark", "args": ["mcp", "--url", dead, "--profile", "extended"]}}}),
            "desktop": self.put(f"{settings}/Claude/claude_desktop_config.json", {"mcpServers": {"web": {"command": "C:\\py\\python.exe", "args": ["-m", "waymark_browser", "mcp", f"--url={dead}"]}}}),
            "project": self.put("work/a/.mcp.json", {"mcpServers": {"waymark": {"type": "http", "url": dead}}}),
            "known project": self.put("work/b/.mcp.json", {"mcpServers": {"waymark": {"type": "http", "url": dead}}}),
        }

    def run_cli(self, *words: str) -> tuple[int, str]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(list(words))
        return code, out.getvalue()


class Finding(Home):
    def test_every_file_a_client_reads_and_nothing_of_other_servers(self):
        self.all_clients()
        found = registrations.find()
        self.assertEqual(sorted((item.label, item.scope, item.port) for item in found.registrations), sorted([
            ("claude-code (waymark)", "user", self.dead), ("claude-code (browser)", "local", 9510), ("codex (waymark)", "user", self.dead), ("cursor (waymark)", "user", self.dead),
            ("vscode (waymark)", "user", self.dead), ("workbuddy (waymark)", "user", self.dead), ("claude-desktop (web)", "user", self.dead),
            ("claude-code (waymark)", "project", self.dead), ("claude-code (waymark)", "project", self.dead)]))
        self.assertNotIn("SECRET", repr(found))
        self.assertNotIn("figma", repr(found), "a server of another program that is not running is no Waymark that is gone")

    def test_an_entry_under_any_name_is_ours_when_a_waymark_answers_there(self):
        self.put(".claude.json", {"mcpServers": {"web": {"url": self.url(self.waymark("0.30.0"))}, "docs": {"url": self.url(self.other_program())}}})
        self.assertEqual([item.name for item in registrations.find().registrations], ["web"])

    def other_program(self) -> int:
        listener = server({"ok": True, "status": "fine"})
        self.addCleanup(listener.server_close)
        self.addCleanup(listener.shutdown)
        return listener.server_port

    def test_what_has_no_address_of_this_computer_is_left_out(self):
        self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": "http://127.0.0.1:${PORT}/mcp"}, "waymark-b": {"url": "${env:WAYMARK}/mcp"}, "waymark-c": {"url": "https://waymark.example.com/mcp"},
                                                     "waymark-d": {"command": "waymark", "args": ["mcp"]}, "waymark-e": {"url": 5}, "waymark-f": None}})
        self.assertEqual(registrations.find().registrations, [])

    def test_a_file_that_is_not_valid_is_named_and_the_rest_is_read(self):
        broken = self.put(".cursor/mcp.json", '{"mcpServers": {"waymark": ')
        self.put(".workbuddy/mcp.json", "{ half")
        self.put("work/a/.mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.live)}}})
        found = registrations.find()
        self.assertEqual((found.unreadable, len(found.registrations)), ([("cursor", broken)], 1), "one that does not name Waymark is not ours to mention")

    def test_current_clients_use_their_own_fields_and_repair_only_the_local_address(self):
        # Several clients keep their MCP configuration among unrelated settings, including copies of the same URL.
        before = self.url(self.dead)
        settings = "AppData/Zed" if registrations.sys.platform == "win32" else ".config/zed"
        configs = {
            "qwen-code": (".qwen/settings.json", "mcpServers", "httpUrl"),
            "gemini-cli": (".gemini/settings.json", "mcpServers", "httpUrl"),
            "kiro": (".kiro/settings/mcp.json", "mcpServers", "url"),
            "antigravity": (".gemini/config/mcp_config.json", "mcpServers", "serverUrl"),
            "zed": (f"{settings}/settings.json", "context_servers", "url"),
            "copilot-cli": (".copilot/mcp-config.json", "mcpServers", "url"),
            "opencode": (".config/opencode/opencode.jsonc", "mcp", "url"),
            "windsurf": (".codeium/windsurf/mcp_config.json", "mcpServers", "serverUrl"),
            "kimi-cli": (".kimi/mcp.json", "mcpServers", "url"),
            "qoder": (".qoder/settings.json", "mcpServers", "url"),
            "lm-studio": (".lmstudio/mcp.json", "mcpServers", "url"),
        }
        files = {}
        for kind, (filename, field, key) in configs.items():
            entry = {key: before + "?profile=extended"}
            if kind in ("opencode", "copilot-cli", "qoder"):
                entry["type"] = "remote" if kind == "opencode" else "http"
            text = json.dumps({"recent": before, field: {"waymark": entry, "other": {key: "https://other.example/mcp"}}})
            if kind in ("zed", "opencode"):
                text = '\ufeff{\r\n  // ' + before + '\r\n' + text[1:-1] + ',\r\n}\r\n'
            files[kind] = self.put(filename, text)
        original = {kind: file.read_bytes() for kind, file in files.items()}
        found = registrations.find()
        self.assertEqual({item.client: item.path for item in found.registrations},
                         {kind: (field, "waymark", key) for kind, (_, field, key) in configs.items()})
        rows, _ = endpoints.registration_rows(self.url(self.live), instances.health(self.url(self.live)),
                                              found, self.home / ".waymark")
        self.assertTrue(all(client in rows[0][1] for client in configs))
        code, out = self.run_cli("clients", "repair", "--from", str(self.dead), "--to", str(self.live))
        self.assertEqual((code, out.count("changed: ")), (0, len(files)), out)
        for kind, file in files.items():
            with self.subTest(kind=kind):
                expected = original[kind].replace((before + "?").encode(), (self.url(self.live) + "?").encode())
                self.assertEqual(file.read_bytes(), expected)
                [backup] = file.parent.glob(file.name + ".waymark-*.bak")
                self.assertEqual(backup.read_bytes(), original[kind])
        self.assertEqual({item.port for item in registrations.find().registrations}, {self.live})

    def test_opencode_command_arrays_and_user_config_root(self):
        here = self.home / "config elsewhere"
        with patch.dict(os.environ, {"XDG_CONFIG_HOME": str(here)}):
            path = self.put(here / "opencode/opencode.json", {"mcp": {"waymark": {
                "type": "local", "command": ["waymark", "mcp", "--url", self.url(self.dead), "--profile", "core"]}}})
            [item] = registrations.find().registrations
            self.assertEqual((item.client, item.file, item.path), ("opencode", path, ("mcp", "waymark", "command", 3)))
            [change] = registrations.move([item], self.live)
            self.assertTrue(change["changed"])
            self.assertEqual(json.loads(path.read_bytes())["mcp"]["waymark"]["command"][3], self.url(self.live))
            preferred = self.put(here / "opencode/opencode.jsonc", {"mcp": {"waymark": {
                "type": "local", "command": ["waymark", "mcp", "--url=" + self.url(self.dead)]}}})
            [item] = registrations.find().registrations
            self.assertEqual((item.file, item.port), (preferred, self.dead))
            for platform in ("linux", "darwin", "win32"):
                paths = {name: file for name, file, _ in registrations.user_files(self.home, platform, os.environ)}
                base = self.home / "AppData/Zed" if platform == "win32" else here / "zed"
                self.assertEqual(paths["zed"], base / "settings.json")
                self.assertEqual(paths["opencode"], preferred)

    def test_repair_preserves_disabled_and_unrelated_entries_and_warns_for_direct_addresses(self):
        dead = self.url(self.dead)
        target = self.waymark("0.36.0", access="token")
        path = self.put(".qwen/settings.json", {
            "mcpServers": {"waymark": {"httpUrl": dead}, "waymark-old": {"disabled": True, "httpUrl": dead}},
            "projects": {"example": {"mcpServers": {"waymark": {"httpUrl": dead}}}},
        })
        self.put(".config/opencode/opencode.json", {"mcp": {"waymark": {"enabled": False, "url": dead}}})
        self.put(".gemini/settings.json", {"mcpServers": {"waymark": {"httpUrl": "https://remote.example/mcp"}}})
        self.put(".kiro/settings/mcp.json", {"mcpServers": {"waymark": {"command": "waymark", "args": ["mcp"]}}})
        [item] = registrations.find().registrations
        self.assertEqual(item.client, "qwen-code")
        code, out = self.run_cli("clients", "repair", "--from", str(self.dead), "--to", str(target), "--client", "qwen-code")
        self.assertEqual(code, 0, out)
        self.assertIn("asks for a token", out)
        self.assertEqual(path.read_text().count(dead), 2)
        self.assertEqual(json.loads(path.read_bytes())["mcpServers"]["waymark"]["httpUrl"], self.url(target))

    def test_ambiguous_endpoints_are_not_rewritten(self):
        url = self.url(self.dead)
        ambiguous = self.put(".qwen/settings.json", {"mcpServers": {
            "waymark-a": {"httpUrl": url, "url": url},
            "waymark-b": {"command": "waymark", "args": ["mcp"], "httpUrl": url}}})
        before = ambiguous.read_bytes()
        self.put(".gemini/settings.json", {"mcpServers": {"waymark": {"url": url}}})
        [item] = registrations.find().registrations
        self.assertEqual((item.client, item.path), ("gemini-cli", ("mcpServers", "waymark", "url")))
        self.assertEqual(self.run_cli("clients", "repair", "--from", str(self.dead), "--to", str(self.live))[0], 0)
        self.assertEqual(ambiguous.read_bytes(), before)

    def test_the_files_are_the_ones_the_console_writes(self):
        source = Path(__file__).resolve().parents[2] / "src" / "tasks" / "clients.ts"
        if not source.is_file():
            self.skipTest("needs the repository")
        kinds = registrations.re.findall(r"\{ kind: '([a-z-]+)', path:", source.read_text(encoding="utf-8"))
        self.assertEqual([client for client, _, _ in registrations.user_files(self.home, "linux", {})], kinds)

    def test_ports_come_from_what_waymark_left_behind(self):
        home = self.home / ".waymark"
        (home / "install.json").write_text(json.dumps({"port": 9601}))
        (home / "app.json").write_text(json.dumps({"url": "http://127.0.0.1:9602"}))
        (home / "service.json").write_text(json.dumps({"targets": [{"port": 9603}, "x"]}))
        (home / "instances" / "rehearsal").mkdir()
        self.assertEqual(instances.recorded(home), sorted([self.live, 9601, 9602, 9603]))
        (home / "rollout.sqlite").write_text("not a database")
        self.assertEqual(len(instances.recorded(home)), 4)


class Doctor(Home):
    def rows(self, url="http://127.0.0.1:9510", info=None, probe=None):
        def without_default(address):  # 9510 may be in use on the computer that runs the test
            return None if address.endswith(":9510") else instances.health(address)
        return endpoints.registration_rows(url, info, registrations.find(probe=probe or without_default), self.home / ".waymark", probe or without_default)

    def test_the_running_waymark_is_named_with_the_command_that_repairs(self):
        self.put("work/a/.mcp.json", {"mcpServers": {"waymark": {"type": "http", "url": self.url(self.dead)}}})
        [(name, value, ok)], steps = self.rows()
        self.assertEqual((name, ok), (f"MCP at {self.dead}", False))
        self.assertIn(f"Running here: v0.36.0 at {self.live}", value)
        self.assertIn(f"  waymark clients repair --from {self.dead} --to {self.live}", steps)
        self.assertIn(str(self.project / ".mcp.json"), "\n".join(steps))

    def test_with_two_running_the_person_chooses(self):
        second = self.waymark("0.35.1")
        self.instance(second)
        self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.dead)}}})
        _, steps = self.rows()
        self.assertIn(f"  waymark clients repair --from {self.dead} --to PORT", steps)
        self.assertIn(f"with one of {min(self.live, second)}, {max(self.live, second)} as PORT", "\n".join(steps))

    def test_a_waymark_that_is_only_not_running_now_is_no_problem(self):
        self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.live)}}})
        rows, steps = self.rows(probe=lambda url: None)
        self.assertEqual((rows[0][2], steps), (True, []))
        self.assertIn("not running now", rows[0][1])
        self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.dead)}}})
        rows, steps = self.rows(probe=lambda url: None)
        self.assertFalse(rows[0][2], "no Waymark was ever set up there")

    def test_starting_says_who_reaches_nobody(self):
        self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.dead)}}})
        self.put(".workbuddy/mcp.json", {"mcpServers": {"waymark": {"command": "waymark", "args": ["mcp", "--autostart", "--url", self.url(self.dead)]}}})
        out = io.StringIO()
        with contextlib.redirect_stdout(out), patch.object(app, "find_app_dir", return_value=self.home):
            self.assertEqual(app.start(None, self.live, False, 1, None), 0)
        self.assertIn(f"Note: cursor (waymark) registered at {self.url(self.dead)}, where no Waymark answers.", out.getvalue())
        self.assertIn(f"waymark clients repair --to {self.live}", out.getvalue())
        with patch.dict(os.environ, {"WAYMARK_HOME": str(self.home / "elsewhere")}):
            self.assertEqual(endpoints.notice(f"http://127.0.0.1:{self.live}"), [])


class Repair(Home):
    def test_one_command_moves_them_all_and_changes_nothing_else(self):
        files = self.all_clients()
        before = {name: path.read_bytes() for name, path in files.items()}
        code, out = self.run_cli("clients")
        self.assertEqual(code, 1, out)
        self.assertIn(f"To repair: waymark clients repair --to {self.live}", out)
        code, out = self.run_cli("clients", "repair", "--from", str(self.dead), "--to", str(self.live), "--dry-run")
        self.assertEqual((code, out.count("would change:")), (0, 8), out)
        self.assertEqual({name: path.read_bytes() for name, path in files.items()}, before, "a dry run changes nothing")
        code, out = self.run_cli("clients", "repair", "--from", str(self.dead), "--to", str(self.live))
        self.assertEqual((code, out.count("changed: ")), (0, 8), out)
        self.assertNotIn("SECRET", out)
        old, new = self.url(self.dead).encode(), self.url(self.live).encode()
        for name, path in files.items():
            with self.subTest(name):
                # The history of Claude Code and a comment hold the same address and are not its registration.
                extra = {"claude": b'"display": "%s"', "codex": b"# %s\r\n"}.get(name, b"")
                kept = before[name].replace(extra % old, b"\0") if extra else before[name]
                self.assertEqual(path.read_bytes(), kept.replace(old, new).replace(b"\0", extra % old if extra else b""))
                [copy] = path.parent.glob(path.name + ".waymark-*.bak")
                self.assertEqual(copy.read_bytes(), before[name])
        self.assertFalse([path for path in self.home.rglob("*") if path.name.endswith(".tmp") or ".waymark-" in path.name and not path.name.endswith(".bak")])
        self.assertEqual({item.port for item in registrations.find().registrations}, {self.live, 9510})

    def test_without_ports_only_what_reaches_nobody_moves_to_the_one_that_runs(self):
        pinned = self.waymark("0.35.1")  # another profile's own Waymark, answers, and is meant
        self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.dead, "?profile=core&agent=me")}, "waymark-shop": {"url": self.url(pinned)}}})
        code, out = self.run_cli("--url", f"http://127.0.0.1:{self.live}", "clients", "repair")
        self.assertEqual(code, 0, out)
        servers = json.loads((self.home / ".cursor/mcp.json").read_text())["mcpServers"]
        self.assertEqual((servers["waymark"]["url"], servers["waymark-shop"]["url"]), (self.url(self.live, "?profile=core&agent=me"), self.url(pinned)))
        code, out = self.run_cli("--url", f"http://127.0.0.1:{self.live}", "clients", "repair")
        self.assertEqual(code, 0)
        self.assertIn("Every registration reaches a Waymark", out)

    def test_it_never_guesses_a_target_and_never_points_at_a_port_without_one(self):
        self.instance(self.waymark("0.35.1"))
        path = self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.dead)}}})
        before, err = path.read_bytes(), io.StringIO()
        with contextlib.redirect_stderr(err), patch.dict(os.environ, {"WAYMARK_URL": f"http://127.0.0.1:{self.dead}"}):
            self.assertEqual(self.run_cli("clients", "repair")[0], 2)
            self.assertEqual(self.run_cli("clients", "repair", "--to", str(self.dead))[0], 2)
        self.assertIn("More than one Waymark runs here", err.getvalue())
        self.assertIn(f"No Waymark answers at {self.dead}", err.getvalue())
        self.assertEqual(path.read_bytes(), before)

    def test_one_client_alone_and_a_note_about_tokens(self):
        guarded = self.waymark("0.36.0", access="token")
        self.all_clients()
        code, out = self.run_cli("clients", "repair", "--from", str(self.dead), "--to", str(guarded), "--client", "codex")
        self.assertEqual((code, out.count("changed: ")), (0, 1), out)
        self.assertIn("asks for a token", out)
        code, out = self.run_cli("--json", "clients")
        listed = json.loads(out)
        self.assertEqual([row["client"] for row in listed["registrations"] if row["address"] == self.url(guarded)], ["codex"])

    def test_a_file_that_changed_meanwhile_is_left_alone(self):
        path = self.put(".cursor/mcp.json", {"mcpServers": {"waymark": {"url": self.url(self.dead)}}})
        found = registrations.find().registrations
        path.write_text(json.dumps({"mcpServers": {"waymark": {"url": self.url(9999)}}}))
        [row] = registrations.move(found, self.live)
        self.assertEqual((row["changed"], json.loads(path.read_text())["mcpServers"]["waymark"]["url"]), (False, self.url(9999)))
        self.assertIn("changed since", row["error"])
        found = registrations.find().registrations
        copy2 = shutil.copy2

        def meanwhile(source, target):
            copy2(source, target)
            path.write_text("{}")
        with patch.object(registrations.shutil, "copy2", meanwhile):
            [row] = registrations.move(found, self.live)
        self.assertEqual((row["changed"], path.read_text(), list(path.parent.glob("*.waymark-*"))), (False, "{}", []))


class Text(unittest.TestCase):
    TOML = """a = 'x' # "y"
[mcp_servers.waymark]
args = ["mcp", "--url",
  'u', # [z]
]
[mcp_servers."my.srv".env]
K = "v\\"w"
[[list]]
one = { two = "2", three = [ "3", { four = "4" } ], n = 1.5 }
when = 1979-05-27T07:32:00Z
many = \"\"\"a
"b" \"\"\"
last = "end"
"""

    def test_toml_strings_with_their_places(self):
        found = {item.path: item.value for item in config_text.texts(self.TOML, toml=True)}
        self.assertEqual(found, {("a",): "x", ("mcp_servers", "waymark", "args", 0): "mcp", ("mcp_servers", "waymark", "args", 1): "--url", ("mcp_servers", "waymark", "args", 2): "u",
                                 ("mcp_servers", "my.srv", "env", "K"): 'v"w', ("list", "one", "two"): "2", ("list", "one", "three", 0): "3", ("list", "one", "three", 1, "four"): "4", ("list", "last"): "end"})
        [item] = [item for item in config_text.texts(self.TOML, toml=True) if item.value == "u"]
        self.assertEqual(config_text.replace(self.TOML, {item: "new"}, toml=True), self.TOML.replace("'u'", "'new'"))

    def test_json_with_comments_keeps_them(self):
        text = '{ // "a": "no"\n "a": ["x", "x",], /* "x" */ "b//c": "http://x/*y*/", "d": "\\u00e9\\"", }'
        found = config_text.texts(text, toml=False)
        self.assertEqual([(item.path, item.value) for item in found], [(("a", 0), "x"), (("a", 1), "x"), (("b//c",), "http://x/*y*/"), (("d",), 'é"')])
        self.assertEqual(config_text.replace(text, {found[1]: "z"}, toml=False), text.replace('"x",]', '"z",]'))
        for broken in ("{", '{"a": }', "[1 2]"):
            with self.assertRaises(ValueError):
                config_text.texts(broken, toml=False)


if __name__ == "__main__":
    unittest.main()
