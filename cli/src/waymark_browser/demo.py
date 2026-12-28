"""`waymark demo`: a scripted agent fills a local mock QA ticket in the running Waymark, then a person takes over.

The ticket page ships inside this package and is served from 127.0.0.1 on a random port; it loads nothing from
anywhere else. The scripted agent is an ordinary MCP client: it initializes a session with clientInfo
``waymark-demo``, so Waymark's ledger attributes its steps the same way it attributes Claude Code's or Codex's.
Nothing is written to the ledger by this script directly.

``--auto`` (for CI) runs the hand-over without a person: fill, pause through the cockpit API, check that the next
write is refused with PAUSED, restore the pause state it found, then read the fill step back from the ledger and check
the SHA-256 of the snapshot it was based on.
"""
from __future__ import annotations

import hashlib
import json
import locale
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socketserver import TCPServer
from typing import Any, Callable, Mapping, Optional

from .client import Client, NotRunningError, WaymarkError, base_url

CLIENT_NAME = "waymark-demo"
PAUSED_MESSAGE = "The user has paused automation in Waymark; wait for the user to resume before retrying."
HASH = re.compile(r"^[0-9a-f]{64}$")
# Exit codes, as elsewhere in the CLI (client.EXIT_CODES): 1 not running, 3 an expectation not met, 4 paused.
EXIT_NOT_RUNNING, EXIT_EXPECTATION, EXIT_PAUSED = 1, 3, 4

FIELDS = ("title", "steps", "expected", "severity")

# The words on the ticket page. The names of its controls are how the scripted agent finds them.
PAGE = {
    "zh": {
        "lang": "zh-CN", "tab": "QA-1042 · Acme Shop（演示）", "banner": "本地假数据工单，不会提交", "heading": "新建 QA 工单",
        "project": "项目", "shop": "Acme Shop（演示）", "ticket": "工单号",
        "title": "标题", "steps": "复现步骤", "expected": "期望结果", "severity": "严重程度",
        "choose": "请选择", "low": "低", "medium": "中", "high": "高", "submit": "提交", "note": "演示页面不会提交",
    },
    "en": {
        "lang": "en", "tab": "QA-1042 · Acme Shop (demo)", "banner": "Local mock ticket. Nothing is submitted.", "heading": "New QA ticket",
        "project": "Project", "shop": "Acme Shop (demo)", "ticket": "Ticket",
        "title": "Title", "steps": "Steps to reproduce", "expected": "Expected result", "severity": "Severity",
        "choose": "Choose", "low": "Low", "medium": "Medium", "high": "High", "submit": "Submit", "note": "The demo page does not submit.",
    },
}

VALUES = {
    "zh": {
        "title": "结算页优惠码输入后总价未刷新",
        "steps": "1. 加入任意商品\n2. 进入结算页\n3. 输入优惠码 DEMO10\n4. 观察总价",
        "expected": "总价立即减少 10%",
        "severity": "high",
    },
    "en": {
        "title": "Checkout total does not refresh after entering a coupon code",
        "steps": "1. Add any item to the cart\n2. Go to checkout\n3. Enter coupon code DEMO10\n4. Watch the total",
        "expected": "The total drops by 10% immediately",
        "severity": "high",
    },
}

TEXT = {
    "zh": {
        "head": "Waymark Browser 本地 Demo",
        "page": "· 工单页面：{url}（本地假数据）",
        "filling": "· 脚本 Agent「waymark-demo」正在填写草稿……",
        "filled": "✓ 已填写：标题、复现步骤、期望结果、严重程度",
        "turn": (
            "现在轮到你：\n"
            "  1. 点网页下方状态栏里的「接管」（或右侧面板里的「接管这个页面」）。脚本 Agent 还能读这个标签页，但不能再写\n"
            "  2. 把「严重程度」改成你认为对的值\n"
            "  3. 按 Ctrl+Shift+M（macOS 上是 Shift+Command+M）打开管理中心：waymark-demo → 本次会话 → 工单标签 → 「填写」步骤，可看到它依据的页面快照\n"
            "按 Enter 让脚本 Agent 再试一次写入（你接管期间会被拒绝）；输入 q 退出。退出后点「交还」，把标签页还给 AI。"
        ),
        "prompt": "> ",
        "answer": "浏览器的回答（原样）：",
        "accepted": "写入成功：现在没有人接管，脚本 Agent 又写了一次标题。",
        "bye": "Demo 结束。工单标签页保留在 Waymark 里，可以继续在管理中心里查看。",
        "not_running": "Waymark 没有在 {url} 运行。先运行 `waymark start`，再运行 `waymark demo`。",
        "paused": "Waymark 当前处于暂停状态（由人控制）。Demo 不会去改这个状态：先在 Waymark 里点「恢复 AI」（或运行 `waymark resume`），再运行 `waymark demo`。",
    },
    "en": {
        "head": "Waymark Browser local demo",
        "page": "· Ticket page: {url} (fake data, local only)",
        "filling": "· Scripted agent \"waymark-demo\" is filling the draft…",
        "filled": "✓ Filled: title, steps to reproduce, expected result, severity",
        "turn": (
            "Your turn:\n"
            "  1. Click \"Take over\" in the bar under the page (or \"Take over this page\" in the panel on the right). The agent can still read this tab but can no longer write to it\n"
            "  2. Change \"Severity\" to what you think is right\n"
            "  3. Press Ctrl+Shift+M (Shift+Command+M on macOS) to open the Agent manager: waymark-demo → this session → the ticket tab → the \"Fill\" step, with the page snapshot it was based on\n"
            "Press Enter to let the agent try writing again (refused while you hold the tab); q to quit. Then click \"Hand back\" to return the tab."
        ),
        "prompt": "> ",
        "answer": "The browser answered (verbatim):",
        "accepted": "Write accepted: nobody holds the tab, so the agent wrote the title again.",
        "bye": "Demo finished. The ticket tab stays open in Waymark; you can keep looking at it in the Agent manager.",
        "not_running": "Waymark is not running at {url}. Run `waymark start` first, then `waymark demo`.",
        "paused": "Waymark is paused (a person has control). The demo does not change that: click \"Resume AI\" in Waymark (or run `waymark resume`), then run `waymark demo` again.",
    },
}


class DemoFailure(Exception):
    """An expectation of --auto was not met."""


# ----------------------------------------------------------------------------- language
def detect_lang(env: Optional[Mapping[str, str]] = None, windows_ui_language: Optional[Callable[[], int]] = None) -> str:
    """zh for a Chinese system language, en otherwise: LC_ALL / LC_MESSAGES / LANG / LANGUAGE, then the locale, then
    (on Windows, where those are usually unset) the user's UI language."""
    env = os.environ if env is None else env
    for name in ("LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"):
        value = env.get(name)
        if value and value not in ("C", "POSIX") and not value.startswith("C."):
            return "zh" if value.lower().startswith("zh") else "en"
    if windows_ui_language is None and os.name == "nt":
        def windows_ui_language() -> int:
            import ctypes
            return int(ctypes.windll.kernel32.GetUserDefaultUILanguage())  # type: ignore[attr-defined]
    if windows_ui_language is not None:
        try:
            return "zh" if windows_ui_language() & 0x3FF == 0x04 else "en"  # LANG_CHINESE
        except Exception:
            pass
    try:
        current = locale.getlocale()[0] or ""
    except (ValueError, TypeError):
        current = ""
    return "zh" if current.lower().startswith(("zh", "chinese")) else "en"


# ----------------------------------------------------------------------------- the local ticket page
def ticket_html(lang: str = "en") -> bytes:
    try:
        from importlib.resources import files
        template = files(__package__).joinpath("demo_assets", "ticket.html").read_bytes()
    except (ImportError, AttributeError, TypeError):  # Python 3.9 zip imports and the like
        with open(os.path.join(os.path.dirname(__file__), "demo_assets", "ticket.html"), "rb") as handle:
            template = handle.read()
    return re.sub(r"\{\{(\w+)\}\}", lambda match: PAGE[lang][match.group(1)], template.decode("utf-8")).encode("utf-8")


CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"


class _LocalServer(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self) -> None:
        """Without asking for the name of 127.0.0.1, which takes half a minute on some Macs."""
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


class TicketServer:
    """Serves ticket.html on 127.0.0.1 and a random free port. Everything else is 404 (the favicon request is 204)."""

    def __init__(self, lang: str = "en"):
        body = ticket_html(lang)

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _send(self, status: int, data: bytes = b"", extra: Optional[dict] = None, head: bool = False) -> None:
                self.send_response(status)
                headers = {"Content-Length": str(len(data)), "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
                           "Referrer-Policy": "no-referrer", "Content-Security-Policy": CSP, **(extra or {})}
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                if data and not head:
                    self.wfile.write(data)

            def _route(self, head: bool) -> None:
                path = self.path.split("?", 1)[0]
                if path == "/ticket.html":
                    self._send(200, body, {"Content-Type": "text/html; charset=utf-8"}, head)
                elif path == "/":
                    self._send(302, b"", {"Location": "/ticket.html"}, head)
                elif path == "/favicon.ico":
                    self._send(204, b"", None, head)
                else:
                    self._send(404, b"not found", {"Content-Type": "text/plain; charset=utf-8"}, head)

            def do_GET(self) -> None:
                self._route(False)

            def do_HEAD(self) -> None:
                self._route(True)

        self.httpd = _LocalServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}/ticket.html"
        self._thread = threading.Thread(target=self.httpd.serve_forever, name="waymark-demo-ticket", daemon=True)

    def __enter__(self) -> "TicketServer":
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


# ----------------------------------------------------------------------------- the scripted agent
def find_refs(snapshot: dict, lang: str = "en") -> dict:
    """Map each ticket field to its ref by the control's name on the page."""
    entries = []
    refs = snapshot.get("refs")
    if isinstance(refs, dict) and refs:
        entries = [(str(info.get("ref") or ref), str(info.get("name") or "")) for ref, info in refs.items() if isinstance(info, dict)]
    else:  # older apps: parse the text lines, [ref=e4] textbox "Title" empty
        for match in re.finditer(r'^\[ref=(e\d+)\] \S+ ("(?:[^"\\]|\\.)*")', snapshot.get("text", ""), re.M):
            entries.append((match.group(1), json.loads(match.group(2))))
    found = {}
    for key in FIELDS:
        label = PAGE[lang][key]
        hits = [ref for ref, name in entries if name.strip() == label]
        if len(hits) != 1:
            raise DemoFailure(f"expected one control named {label!r} on the ticket page, found {len(hits)} in the snapshot")
        found[key] = hits[0]
    return found


# Waymark shows an agent at most 60 characters of a field's value: "first 60…" (N chars).
VALUE_LIMIT = 60
FILLED = re.compile(r' filled value=("(?:[^"\\]|\\.)*")(?: \((\d+) chars\))?')
SELECTED = re.compile(r' selected=("(?:[^"\\]|\\.)*")')


def shown(value: str) -> tuple:
    chars = list(value)
    return ("".join(chars[:VALUE_LIMIT]) + "…", len(chars)) if len(chars) > VALUE_LIMIT else (value, None)


def check_fields(snapshot: dict, refs: dict, values: dict, lang: str = "en") -> str:
    """Each text field must show exactly the value the agent filled; the severity select must show High."""
    lines = {match.group(1): line for line in str(snapshot.get("text", "")).splitlines() for match in [re.match(r"^\[ref=(e\d+)\] ", line)] if match}
    for key in ("title", "steps", "expected"):
        line = lines.get(refs[key], "")
        found = FILLED.search(line)
        check(bool(found), f"{key} ({refs[key]}) is not filled on the page: {line or 'not in the snapshot'}")
        got = (json.loads(found.group(1)), int(found.group(2)) if found.group(2) else None)
        check(got == shown(values[key]), f"{key} ({refs[key]}) shows {got[0]!r}, expected {shown(values[key])[0]!r}")
    line = lines.get(refs["severity"], "")
    selected = SELECTED.search(line)
    label = json.loads(selected.group(1)) if selected else ""
    wanted = PAGE[lang][values["severity"]]
    check(label == wanted, f"severity ({refs['severity']}) shows {label!r}, expected {wanted!r}: {line or 'not in the snapshot'}")
    return f"title, steps, expected result filled as sent; severity {label!r}"


def raw_answer(error: WaymarkError) -> str:
    payload = error.data if isinstance(error.data, dict) and error.data else {"error": str(error), **({"code": error.code} if error.code else {})}
    return json.dumps(payload, ensure_ascii=False)


def check(condition: bool, message: str) -> None:
    if not condition:
        raise DemoFailure(message)


class Demo:
    def __init__(self, url: str, lang: str, out: Callable[[str], None] = print, speed: Optional[str] = None):
        self.url = base_url(url)
        self.lang = lang
        self.text = TEXT[lang]
        self.values = VALUES[lang]
        self.out = out
        self.speed = speed
        # No X-Waymark-* headers: the agent is identified by its MCP clientInfo alone, like any other MCP client.
        self.agent = Client(self.url, timeout=120, headers={}, stateless=False, client_name=CLIENT_NAME)
        # The cockpit API (status, pause, ledger) is what a person's window uses; it takes no identity.
        self.cockpit = Client(self.url, timeout=30, headers={})
        self.page: Optional[int] = None
        self.refs: dict = {}
        self.fill_trace: Optional[str] = None

    # --- steps shared by both modes
    def preflight(self) -> Optional[int]:
        if not self.cockpit.health():
            self.out(self.text["not_running"].format(url=self.url))
            return EXIT_NOT_RUNNING
        if self.cockpit.api("status").get("paused"):
            self.out(self.text["paused"])
            return EXIT_PAUSED
        return None

    def fill(self, ticket_url: str) -> dict:
        self.agent.initialize()
        tab = self.agent.call("tabs", {"action": "new", "url": ticket_url})
        self.page = int(tab["id"])
        snapshot = self.agent.call("snapshot", {"page": self.page})
        self.refs = find_refs(snapshot, self.lang)
        fields = [{"ref": self.refs[key], "value": self.values[key]} for key in FIELDS]
        # speed: a typing tier of act; `waymark verify` asks for "fast" on this local page to stay inside its minute.
        result = self.agent.call("act", {"page": self.page, "kind": "fill", "fields": fields, **({"speed": self.speed} if self.speed else {})})
        self.fill_trace = result.get("traceId") if isinstance(result, dict) else None
        return {"tab": tab, "snapshot": snapshot, "result": result}

    def write_title_again(self) -> Any:
        return self.agent.call("act", {"page": self.page, "kind": "fill", "fields": [{"ref": self.refs["title"], "value": self.values["title"]}]})

    def close(self) -> None:
        self.agent.end_session()

    # --- interactive
    def interactive(self, ticket: TicketServer, read_line: Callable[[str], str] = input) -> int:
        out, text = self.out, self.text
        out(text["head"])
        out(text["page"].format(url=ticket.url))
        out(text["filling"])
        self.fill(ticket.url)
        out(text["filled"])
        out(text["turn"])
        while True:
            try:
                line = read_line(text["prompt"])
            except EOFError:
                break
            if line.strip().lower() in ("q", "quit", "exit"):
                break
            try:
                self.write_title_again()
                out(text["accepted"])
            except NotRunningError:
                raise
            except WaymarkError as error:
                out(text["answer"])
                out(raw_answer(error))
        out(text["bye"])
        return 0

    # --- automatic (CI)
    def automatic(self, ticket: TicketServer) -> int:
        out = self.out
        out(self.text["head"] + " --auto")
        out(self.text["page"].format(url=ticket.url))
        filled = self.fill(ticket.url)
        opener = (filled["tab"].get("openedBy") or {}).get("agent")
        check(opener == CLIENT_NAME, f"the ticket tab was attributed to {opener!r}, not {CLIENT_NAME!r}")
        check(bool(self.fill_trace), "the fill step returned no traceId")
        out(f"[1/5] filled tab {self.page} (trace {self.fill_trace})")

        status = self.cockpit.api("status")
        check(not status.get("paused"), "automation was paused by someone else after the demo started; not touching it")
        original = bool(status.get("paused"))
        paused_by_demo = False
        try:
            self.cockpit.api("control", {"paused": True})
            paused_by_demo = True
            check(self.cockpit.api("status").get("paused") is True, "POST /api/control {paused: true} did not pause automation")
            out("[2/5] paused through POST /api/control")
            try:
                self.write_title_again()
            except WaymarkError as error:
                answer = raw_answer(error)
                check(error.code == "PAUSED", f"the write while paused failed with {error.code!r}, not PAUSED: {answer}")
                check(str(error) == PAUSED_MESSAGE, f"unexpected PAUSED message: {str(error)!r}")
                out(f"[3/5] write refused while paused: {answer}")
            else:
                raise DemoFailure("the write while paused was accepted")
        finally:
            if paused_by_demo:
                self.restore_pause(original)
                out(f"      pause state restored to paused={str(original).lower()}")

        evidence = self.verify_ledger()
        out(f"[4/5] ledger: {CLIENT_NAME} fill {evidence['event']} on tab {self.page}, basis snapshot {evidence['snapshot']}")
        out(f"      basisSnapshotHash {evidence['hash']}")
        out(f"      sha256(snapshot text) {evidence['computed']}  match")
        out(f"      refused write recorded: mcp.call act code PAUSED ({evidence['refusal']})")
        fields = self.verify_page()
        out(f"[5/5] the ticket now shows: {fields}")
        out("demo --auto: OK")
        return 0

    def restore_pause(self, original: bool, attempts: int = 3) -> None:
        """Put the pause state back as the demo found it; a failure here is reported, never swallowed."""
        import time
        last: object = None
        for attempt in range(attempts):
            try:
                self.cockpit.api("control", {"paused": original})
                last = self.cockpit.api("status").get("paused")
                if bool(last) == original:
                    return
            except WaymarkError as error:
                last = error
            time.sleep(0.5 * (attempt + 1))
        raise DemoFailure(f"could not restore the pause state to paused={str(original).lower()} ({last}); run `waymark {'pause' if original else 'resume'}`")

    def verify_page(self) -> str:
        """Snapshot the ticket again and check what the page holds: the three texts as filled, severity High."""
        return check_fields(self.agent.call("snapshot", {"page": self.page}), self.refs, self.values, self.lang)

    def verify_ledger(self) -> dict:
        """Read this run's fill step back and check its snapshot basis by recomputing the SHA-256 of the snapshot."""
        traced = self.agent.call("audit", {"action": "get", "id": self.fill_trace})
        check(isinstance(traced, dict) and isinstance(traced.get("event"), dict), f"audit get {self.fill_trace} found no event")
        event, snapshot = traced["event"], traced.get("snapshot")
        actor = event.get("actor") or {}
        check(event.get("action") == "fill" and event.get("status") == "success", f"trace {self.fill_trace} is {event.get('action')}/{event.get('status')}, not a successful fill")
        check(event.get("pageId") == self.page, f"the fill was recorded on tab {event.get('pageId')}, not {self.page}")
        check(actor.get("agent") == CLIENT_NAME and actor.get("source") == "mcp-client", f"the fill was attributed to {actor.get('agent')!r} ({actor.get('source')}), not {CLIENT_NAME!r} from its MCP clientInfo")
        check((actor.get("client") or {}).get("name") == CLIENT_NAME, f"the fill carries clientInfo {actor.get('client')!r}")
        basis_hash, basis_id = event.get("basisSnapshotHash"), event.get("basisSnapshotId")
        check(bool(basis_id) and isinstance(basis_hash, str) and bool(HASH.match(basis_hash)), f"the fill has no snapshot basis (id {basis_id!r}, hash {basis_hash!r})")
        check(isinstance(snapshot, dict) and snapshot.get("id") == basis_id, f"basis snapshot {basis_id} is not in the ledger")
        computed = hashlib.sha256(str(snapshot.get("text", "")).encode("utf-8")).hexdigest()
        check(computed == basis_hash, f"sha256 of snapshot {basis_id} is {computed}, the fill says {basis_hash}")
        check(str(snapshot.get("url", "")).split("?")[0].endswith("/ticket.html"), f"the basis snapshot is of {snapshot.get('url')!r}, not the ticket page")

        # The same entry as the person's window lists it, and the refusal: nothing written to the page after the fill.
        listed = self.cockpit.api(f"audit/events?limit=200&agent={CLIENT_NAME}&action=fill")
        check(any(item.get("id") == event["id"] for item in listed), f"fill {event['id']} is missing from the ledger list for agent {CLIENT_NAME}")
        later = [item for item in listed if item.get("sequence", 0) > event.get("sequence", 0)]
        check(not later, f"the ledger has {len(later)} fill step(s) after the refused write")
        calls = self.cockpit.api(f"audit/events?limit=200&calls=1&agent={CLIENT_NAME}&action=mcp.call")
        refusals = [item for item in calls if item.get("sequence", 0) > event.get("sequence", 0)
                    and (item.get("detail") or {}).get("tool") == "act" and (item.get("detail") or {}).get("code") == "PAUSED"]
        check(bool(refusals), "the refused write is not in the ledger as an mcp.call with code PAUSED")
        return {"event": event["id"], "snapshot": basis_id, "hash": basis_hash, "computed": computed, "refusal": refusals[0].get("id")}


def run(url: Optional[str], port: Optional[int], auto: bool, lang: Optional[str],
        out: Callable[[str], None] = print, read_line: Callable[[str], str] = input, speed: Optional[str] = None) -> int:
    target = f"http://127.0.0.1:{port}" if port else base_url(url)
    language = lang or detect_lang()
    demo = Demo(target, language, out, speed)
    try:
        refused = demo.preflight()
        if refused is not None:
            return refused
        with TicketServer(language) as ticket:
            try:
                return demo.automatic(ticket) if auto else demo.interactive(ticket, read_line)
            finally:
                demo.close()
    except NotRunningError:
        out(TEXT[language]["not_running"].format(url=demo.url))
        return EXIT_NOT_RUNNING
    except DemoFailure as failure:
        print(f"demo --auto FAILED: {failure}" if auto else f"demo FAILED: {failure}", file=sys.stderr)
        return EXIT_EXPECTATION
