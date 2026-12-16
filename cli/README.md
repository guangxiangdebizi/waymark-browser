<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
# waymark-browser

Command-line companion for **[Waymark](https://github.com/guangxiangdebizi/waymark-browser)**, an open-source desktop browser that AI agents and people use together. Waymark gives agents an MCP endpoint, keeps their clipboard and pointer isolated from your desktop, routes CAPTCHAs through local OCR → AI → human hand-off, and records every action with the page snapshot it was based on.

This package installs and runs the desktop app, drives it from your terminal, and bridges it to MCP clients that only speak stdio. It brings ddddocr, so local CAPTCHA solving works out of the box.

```bash
pip install waymark-browser            # or, without pip: npx waymark-browser
```

Waymark itself is an Electron app, so you also need **Node.js 22+**.

The desktop interface supports English (default), Simplified Chinese, Japanese, Korean, Spanish, French, German and Portuguese. Choose **Settings → Language** in the app, or use the selector on the start or audit page. The choice persists across restarts. CLI commands, diagnostics and MCP fields remain in English.

## Repeated calls from Python

Use one client per sequential task instead of spawning the CLI for each command.
The client connects to an already running Waymark. It uses CLI identity headers and
session routing, and reuses the HTTP connection for loopback URLs. To continue an
existing CLI task, use its exact `--agent`, `--session` and endpoint, or the
corresponding `WAYMARK_AGENT`, `WAYMARK_SESSION` and `WAYMARK_URL` environment variables.

```python
from waymark_browser import WaymarkClient

with WaymarkClient(agent="report", session="report-run-1") as wm:
    tab = wm.call("tabs", {"action": "new", "url": "about:blank"})
    try:
        for _ in range(100):
            assert wm.call("evaluate", {"page": tab["id"], "expression": "1+1"})["result"] == 2
    finally:
        wm.call("tabs", {"action": "close", "page": tab["id"]})
```

Use `wm.tools()` for available tools. Connection failures raise
`waymark_browser.client.WaymarkError`; the client never replays the failed action.
Leaving the context closes the connection, not the task or any remaining tabs.

## Quick start

```bash
waymark setup        # build the app from bundled source into ~/.waymark/app
waymark start        # open the browser window; MCP at http://127.0.0.1:9510/mcp
waymark doctor       # check Node.js, the install and the connection
```

In mainland China, install the CLI with `pip install -i https://pypi.tuna.tsinghua.edu.cn/simple waymark-browser`. Setup uses the app source bundled in the wheel. The npm and Electron steps still require a network connection and retry on npmmirror after failure or 60 seconds without progress.

On a Linux server without a display, use `xvfb-run -a waymark start --foreground`.

### Local demo

With Waymark running, `waymark demo` serves a mock QA ticket (fake data) from 127.0.0.1 and has a scripted agent, an MCP client named `waymark-demo`, fill it in a new tab. You then press **Pause AI** (AI panel → Activity; the AI status pill at the top opens the panel), change a field yourself, and find the agent's fill step and its basis snapshot in the Agent manager (Ctrl+Shift+M, Shift+Command+M on macOS). Press Enter to have the agent try again: while paused, Waymark refuses with `PAUSED`.

```bash
waymark demo                  # --lang zh|en, --port N for a Waymark on another port
waymark demo --auto           # unattended: fill, pause, refused write, restore, ledger and snapshot SHA-256 checks; exit 0 when all pass
```

The demo never starts Waymark and does not run while it is paused. Walkthroughs per system and agent: [docs/quickstart](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/quickstart/README.md). What Waymark stores locally: [docs/local-data.md](https://github.com/guangxiangdebizi/waymark-browser/blob/main/docs/local-data.md).

`waymark setup --archive FILE` installs the app from a local source `.tar.gz` (for example `git archive --format=tar.gz --prefix=waymark-browser/ HEAD`). `waymark setup --ref COMMIT` downloads a specific commit from GitHub. `.waymark-source.json` in the app folder records the source and its SHA-256.

**Windows:** If Smart App Control blocks pip's `waymark.exe`, use the Python interpreter that installed the package: `python -m waymark_browser setup`, then `python -m waymark_browser start`. This works for every subcommand without disabling the policy. If the Electron download is blocked, set `$env:ELECTRON_MIRROR` to a trusted Electron mirror in PowerShell before running setup.

**macOS:** Homebrew's Python refuses `pip install` outside a virtual environment; use `pipx install waymark-browser` (or a venv). If `waymark setup` reports `CERTIFICATE_VERIFY_FAILED` on a python.org Python, run its `Install Certificates.command` once. MCP clients started from the Dock do not see your shell's `PATH`, so give them the full path from `which waymark`. Shortcuts in the app use Command (⌘T, ⌘W, ⌘[ / ⌘] for back / forward).

## Connect an AI agent

Claude Code (HTTP):

```bash
claude mcp add --transport http waymark http://127.0.0.1:9510/mcp
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.waymark]
url = "http://127.0.0.1:9510/mcp"
```

Clients that only support stdio:

```json
{ "mcpServers": { "waymark": { "command": "waymark", "args": ["mcp", "--autostart"] } } }
```

Windows stdio alternative (replace `python` with the full interpreter path if needed):

```json
{ "mcpServers": { "waymark": { "command": "python", "args": ["-m", "waymark_browser", "mcp", "--autostart"] } } }
```

## Drive the browser from the terminal

```bash
waymark open https://example.com     # -> Opened tab 2
waymark snapshot 2                   # interactive elements with refs e1, e2, ...
waymark fill 2 e4="noise cancelling headphones"   # REF=VALUE; the older REF VALUE pairs work too
waymark press 2 Enter
waymark read 2 --limit 2000          # visible text (or --html for the rendered DOM)
waymark read 2 --offset 2000         # the next part of a long page
waymark read 2 --grep price          # only the lines that mention price, with line numbers
waymark tabs --mine                  # only the tabs you opened; `tabs` marks yours with (yours)
waymark screenshot 2 --out shot.jpg --jpeg --max-width 1200   # bytes come back over HTTP, so this works remotely
waymark audit --limit 20             # what happened, when, on which page
waymark pause / waymark resume       # take the browser back from agents
```

### Who is driving

Every command tells Waymark who ran it, so the trace can be read per agent. `--agent NAME` (or `WAYMARK_AGENT`) says it
explicitly; otherwise the CLI recognises the agent from its own environment (`AI_AGENT`, `CLAUDECODE`, `CODEX_*`,
`WORKBUDDY_*`, `CURSOR_AGENT`, ...) and reports `human` when run in an interactive terminal. `--session` /
`WAYMARK_SESSION` groups commands into one session (an agent's own session id is used when it exports one), and
`--window` / `WAYMARK_WINDOW` labels the window or worker. Nothing is guessed: with no marker and no terminal the agent
is `unknown`. Check with `waymark whoami`. Details: [docs/provenance.md](../docs/provenance.md).

```bash
export WAYMARK_AGENT=codex WAYMARK_SESSION=refund-batch-7 WAYMARK_WINDOW="codex #2"
waymark open https://example.com
waymark sessions --of codex          # this session, with its tabs and steps
waymark session s:refund-batch-7     # every step, with errors
waymark stats --days 7               # ddddocr runs, pointer paths, tokens, suggestions
```

All commands accept `--json` for machine-readable output and `--url` (or `WAYMARK_URL`) to target another instance. Every command has examples in `waymark COMMAND --help`. Calls to a Waymark on this machine (127.0.0.1, localhost) never go through a system or `HTTP_PROXY` proxy. `waymark call TOOL '{"json": "args"}'` reaches any MCP tool directly; the arguments can also be `key=value` (typed by the tool's schema), `key:=json`, `key==text`, `@FILE`, `--args-file FILE` or `-` (stdin), which needs no quoting in PowerShell. Likewise `batch --file FILE`, `scripts --save NAME --file FILE`, `eval --file FILE` and `type`/`paste --text-file FILE` read from a file, or from stdin with `-` (UTF-8, or UTF-16 as Windows PowerShell 5 writes it); in PowerShell prefer these to inline JSON and to `@FILE`, which is splatting there. PAGE can be left out of page commands (the tab this session used last). `--ascii` (or `WAYMARK_ASCII=1`) prints ASCII-only JSON for consoles that are not UTF-8. Exit codes: 2 bad arguments or no tab, 4 paused, 5 tab closed or unknown, 6 stale ref, 7 connection lost, 1 other failures.

| Command | What it does |
|---|---|
| `setup [--dir] [--ref \| --archive]` | Install and build the app, using bundled source by default |
| `start [--port] [--foreground]` / `stop` | Run the desktop app in the background or attached |
| `status`, `doctor` | Automation state, pending challenges; environment checks. `doctor --mcp-endpoint URL` also checks, read only, that the MCP client registered at that local URL reaches the same Waymark process as the CLI, and says how to align them if not |
| `tabs [--mine]`, `tabs close PAGE`, `open`, `goto`, `back`, `forward`, `reload`, `close` | Tabs and navigation |
| `snapshot`, `read [--offset N] [--grep P]`, `click`, `hover`, `fill REF=VALUE ...`, `paste`, `press`, `scroll`, `wait` | Page actions by snapshot ref |
| `eval PAGE EXPRESSION` / `--file F` | Run JavaScript in a page, if the owner allowed page scripts |
| `auth [SITE...] [--offline] [--refresh] [--account]` | Signed in or not, per site, as the site answers (one GET with its cookies, outside every tab); `--offline` reads cookie metadata only. Never shows cookie values (docs/auth-status.md) |
| `passwords [--enabled on\|off] [--auto-save on\|off]` | Local desktop preview (Electron and managed direct Chrome/Edge/Chromium). Read or update the protected sign-in and save-by-default switches. Manage accounts in the desktop menu, not through command-line arguments. |
| `download PAGE URL\|REF [--out FILE\|DIR\|-]`, `downloads [get\|delete ID]` | Download a file into Waymark's downloads folder and, with `--out`, to here (checked by SHA-256); list, fetch or delete saved downloads |
| `audit`, `trace ID` | Action ledger and the snapshot behind one action |
| `challenge [action] [id]` | Inspect or advance CAPTCHA jobs |
| `pause`, `resume` | User control lease: agents are refused while paused |
| `activate PAGE`, `screenshot PAGE [--out FILE\|-] [--base64] [--max-width N] [--jpeg] [--full]` | Bring a tab to the front; save a screenshot (here, on stdout, or in the app's trace folder) |
| `whoami`, `name LABEL` | How Waymark identifies you; name your session in the trace |
| `agents`, `sessions [--of AGENT] [-q TEXT]`, `session KEY` | Which agents used Waymark, their sessions, and every step of one session |
| `stats [--days N] [--of AGENT]`, `insights` | Statistics and improvement suggestions |
| `usage --input N --output N [--model M]` | Report the model tokens your session spent |
| `manager`, `dashboard` | Open the agent manager or the insights window |
| `prune --days N [--yes]` | Delete trace entries older than N days (dry run without `--yes`) |
| `mcp [--autostart]` | stdio MCP bridge |
| `tools`, `call` | Raw MCP access |

## 中文说明

`waymark-browser` 是开源 AI 浏览器 Waymark 的命令行工具：一条命令安装并启动浏览器、在终端里打开网页/点击/填写/选择/截图/读取、查看每个 agent（Claude Code、Codex、WorkBuddy……）在哪些会话和标签页里做了什么（`waymark agents / sessions / session`）、查看统计与改进建议（`waymark stats`），并为只支持 stdio 的 MCP 客户端提供桥接。所有命令都支持 `--json`，方便 agent 调用。自带本地 ddddocr 验证码识别，装好即可用。需要 Node.js 22 及以上。

License: MIT
## 0.9 browser tools

```text
waymark grep "Search" --over ax --context 1
waymark grep "^chapter" --over content --regex --limit 20
waymark upload --page 2 --ref e4 C:\fixtures\sample.txt
waymark upload --page 2 --ref e4
waymark diff --page 2
waymark tab-groups update --name "Inventory" --color "#335588" --collapsed
waymark tab-groups remove --page 2
waymark tab-groups move --page 2
waymark save-skill inventory "Check the inventory page" --step "Open the inventory view"
waymark list-skills inventory
waymark mark-skill-run inventory
waymark read --page 2 --limit 1000 --offset 1000 --json
waymark pdf --page 2 --page-size A4
waymark windows create --site https://example.com
waymark windows close --window-id 2
waymark history example --since 2026-12-01T00:00:00Z
```

Upload paths must be under the Waymark server's allowed roots (`uploads.allowedRoots`). PDF output goes to the server's downloads directory. `history` defaults to the current task; use `--scope all` only when the owner allows cross-task access. For a long read, use the returned `nextOffset` rather than calculating it from display text.
