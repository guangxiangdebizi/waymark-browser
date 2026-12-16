<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
<p align="center"><img src="docs/images/logo.svg" width="72" alt="Waymark logo"></p>

<h1 align="center">Waymark Browser</h1>

<p align="center"><b>A desktop browser your coding agent drives and you can take over.</b><br>
Claude Code or Codex works in a real window. Press <i>Pause AI</i> to take the same tab, fix what it got wrong, hand it back, then trace each agent step to the page snapshot it acted on.</p>

<p align="center">
<a href="https://pypi.org/project/waymark-browser/"><img src="https://img.shields.io/pypi/v/waymark-browser.svg" alt="PyPI"></a>
<a href="https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml"><img src="https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
<a href="README.zh-CN.md">中文</a>
</p>

<p align="center"><img src="docs/images/handoff-4steps-en.png" width="860" alt="Four steps on Windows: Claude Code fills a mock QA ticket and the tab carries an AI badge, a person pauses it and its next write is refused, the person changes Severity in the same tab, then finds the fill step with its snapshot and SHA-256 in the Agent manager"></p>

<p align="center">
<a href="docs/quickstart/README.md#run-the-local-demo"><b>▶ Run the local demo</b></a> ·
<a href="docs/quickstart/windows-claude-code.md">Windows + Claude Code</a> ·
<a href="docs/quickstart/windows-codex.md">Windows + Codex</a> ·
<a href="docs/quickstart/macos-claude-code.md">macOS + Claude Code</a> ·
<a href="docs/quickstart/macos-codex.md">macOS + Codex</a>
</p>

    pip install waymark-browser && waymark setup && waymark start
    waymark demo        # opens a mock QA ticket and lets a scripted agent fill it; you take over

The demo uses a local page with fake data. Nothing is signed in and nothing leaves your machine except what your own agent's model provider receives.
What Waymark stores locally and how to delete it: [docs/local-data.md](docs/local-data.md).

![Waymark in English: the start page and activity from the bundled local demo](docs/images/en/main.png)

## Automation first. AI second. People last.

Most agent browsers send everything to the model, and when the model gets stuck they send it to a person. Model calls are not free. Every screenshot, retry and "move the mouse a bit" costs tokens, latency and money. Waymark puts a **deterministic automation layer in front of the model**:

| Step | Who handles it | Examples |
|---|---|---|
| 1. **Automation** | The browser itself, locally and at no token cost | Pointer paths, waits and settling, scroll-into-view, isolated clipboard, local `ddddocr` on text, animated, slider and click-in-order CAPTCHAs, challenge detection |
| 2. **AI** | Your agent, only for the decisions that need it, with a fixed retry budget | Which element to click, what to type, recovering from challenges automation could not clear |
| 3. **People** | You, only when both of the above give up | Hard CAPTCHAs, logins, approvals. The page freezes for automation and the task resumes from its checkpoint |

The agent says *click e12*. Everything below that sentence is the browser's job, and the agent's context stays small.

## Every automation step is a plugin

The automation layer is a set of **capability slots**. Each slot has a built-in default, and you can swap in your own JavaScript module or a process in any language, for example a Python model trained on your own data. You can switch providers at runtime from the side panel or the API. Every ledger entry records which provider and version did the work.

| Slot | Built-in | Bring your own |
|---|---|---|
| **Pointer movement**: every agent click, hover and idle movement | Curved Bézier path | [Minimum-jerk reach with Fitts-law timing](examples/plugins/pointer-minimum-jerk.mjs), [WindMouse in Python](examples/plugins/pointer_model.py), or your own model trained on recorded mouse traces |
| **Keyboard**: every character the agent types | Human-paced typing: key hold time, uneven gaps, word pauses, corrected typos | Your own typing-cadence model, or `action.keyboard.fast` when speed matters more |
| **Pacing**: when each agent step starts | Human reaction and reading time, added only when the agent answered faster than a person could | [A fixed think time](examples/plugins/pacing-fixed.mjs), or your own reaction model |
| **Idle behaviour**: what the pointer does while the agent thinks | Looks at new content, reads, rests, clicks empty page, scrolls and briefly visits links, all undone before the agent's next step | [A line-by-line reader](examples/plugins/idle-reader.mjs), or `idle.drift` to hover only |
| **CAPTCHA solving**: the first step in the challenge chain | Local `ddddocr` worker | [Any OCR engine or fine-tuned model in a separate process](examples/plugins/ocr_solver.py) |
| **Clipboard**: where agent copy and paste go | Isolated per-session clipboard; system clipboard on request | Any provider with `read` / `write` / paste |

Many sites look at *how* input arrives: pointer paths, speed profiles, hover and dwell, key hold and press timing. A click that teleports to the centre of a button, or text that appears 60 characters a second with 0 ms key holds, looks nothing like a person, so input behaviour should be a model you control rather than a constant. Plugins only compute results: a path from coordinates, text from an image. Waymark executes them, so a plugin never sees the page, cookies or DOM. A plugin that throws or times out falls back to the built-in, and the agent's action still succeeds. See [docs/plugins.md](docs/plugins.md).

<p align="center"><img src="docs/images/en/models.png" width="340" alt="Choosing providers for each capability slot in the side panel"></p>

## Measured against a published AI-agent detector

[AgentShield](https://arxiv.org/abs/2610.41181) (IEEE S&P 2027) spots browser agents by how they fill in forms. We gave the
same model (DeepSeek V4.1 Flash) the paper's task through browser-use and through Waymark, 10 sessions per form, and scored
them with the paper's own detector (0 = human, 1 = automated):

| Form | Humans (paper) | browser-use | Waymark 0.4.0 | Waymark 0.5.0 |
|---|---|---|---|---|
| Simple form | 0.03 | 1.00 | **0.00** | **0.00** |
| Dynamic form, 22 fields revealed one by one | 0.04 | 0.96 | **0.05** | **0.13** |
| Key hold / pointer moves per session (dynamic) | 108 ms / 175 | 11 ms / 0 | 121 ms / 172 | 115 ms / 151 |
| Median reaction (dynamic) | 3.3 s | 4.8 s | 8.1 s | 6.6 s |

All Waymark sessions submitted the form. In 0.5.0 no session falls outside the human range on key timing, pointer
movement or reaction time, and reaction is closer to a person's. It is still slower than a person: the gap left is the
LLM round trip.
Method, caveats and raw data: [docs/benchmark-agentshield.md](docs/benchmark-agentshield.md).

## What else you get

- **A real browser window you can use.** Tabs, omnibox, back/forward, context menus and shortcuts all work. The pages the agent works in are ordinary tabs, marked with an `AI` badge.
- **Eight interface languages.** English (default), Simplified Chinese, Japanese, Korean, Spanish, French, German and Portuguese. Choose **Settings → Language**, or use the selector on the start page or audit page. Your choice is saved across restarts.
- **MCP endpoint for any agent.** `tabs`, `navigate`, `snapshot`, `read`, `act`, `wait`, `challenge`, `audit`, `capabilities`. Works with Claude Code, Codex, Cursor and anything that speaks MCP over HTTP or stdio.
- **Many agents, one browser, every step attributed.** Claude Code, Codex, WorkBuddy, scripts and you can work in Waymark at the same time. Each step records which agent did it (and how that was known: declared, MCP clientInfo, the agent's environment, a terminal), which of its sessions and windows, in which tab. The **agent manager** window (Ctrl+Shift+M, `/agents`) browses agent → session → tab → step with screenshots and the snapshot behind each step; tabs an agent opened carry its name. See [docs/provenance.md](docs/provenance.md).
- **Insights you can act on.** The **insights** window (Ctrl+Shift+D, `/insights`, `waymark stats`) counts what Waymark did for the agents (ddddocr solves, human pointer paths and keystrokes, idle behaviour, CAPTCHAs met), compares agents, estimates browser tokens and the tokens Waymark saved (always labelled as estimates, with the formula), and suggests improvements: redundant snapshots, repeated URLs and step sequences worth scripting, failure hot spots, slow sites.
- **CAPTCHAs that are not one still image.** Many challenges hide part of the answer from a single screenshot: the slider gap appears only while the handle is held, the prompt plays its characters one after another, the code blinks in one character at a time. Waymark samples frames for these, holds the handle the way a hand does and compares what the press revealed, keeps a played prompt in order, merges a blinking code into one frame, and then gives ddddocr the image (or ordered images) each of its models expects: `classification` reads text, `detection` finds the characters to click, and a shape search covers what the detector misses. Drags ease into the gap, overshoot a few pixels and come back. The ledger records how many frames were taken and which method ran, never the answer.
- **Traceable actions.** Every navigation, click, fill and read is written to a local ledger. Each entry records the session, before and after URLs, duration, the provider that ran it, and the SHA-256 of the snapshot it was based on. Click any step in the side panel or on `/audit` to see the element the agent targeted.
- **Isolated input by default.** Agent mouse and keyboard events go only to the target tab. Clipboard operations go to a per-session virtual clipboard, so your system clipboard and cursor stay yours. A global clipboard mode is one switch away.
- **Idle behaviour you can trust.** While the agent thinks, the pointer behaves like a person deciding: it reads, rests, scrolls and now and then glances at another page. Before the agent's next step everything is undone and the agent finds the page exactly as it left it. Checkout, sign-in, payment and application pages, unsaved forms and your own protected sites are never left.
- **You hold the lease.** Press *Pause AI* and every agent read and write is refused until you resume.
- **Untrusted content stays data.** Page-derived tool output is wrapped in nonce-tagged `UNTRUSTED_PAGE_CONTENT` markers. Password values never enter snapshots, and fill values and OCR answers never reach the ledger.

<table>
<tr>
<td><img src="docs/images/en/challenges.png" alt="English challenge panel showing the bundled local test fixture"></td>
<td><img src="docs/images/en/audit.png" alt="English audit ledger showing local demo actions"></td>
</tr>
<tr>
<td align="center">CAPTCHA jobs: local OCR → AI → you</td>
<td align="center">Full audit ledger with search and per-action detail</td>
</tr>
</table>

## Quick start

You need **Node.js 22+** and Python 3.9+. One command installs and starts everything:

```bash
npx waymark-browser                # installs the CLI, ddddocr and the app on first run, then starts it
```

Or with pip:

```bash
pip install waymark-browser        # includes local ddddocr CAPTCHA solving
waymark setup                      # builds the app from bundled source into ~/.waymark/app
waymark start                      # opens the browser; MCP at http://127.0.0.1:9510/mcp
```

**Mainland China:** Install the CLI from the Tsinghua PyPI mirror, then run the same setup and start commands:

```bash
pip install -i https://pypi.tuna.tsinghua.edu.cn/simple waymark-browser
python -m waymark_browser setup
python -m waymark_browser start
```

The wheel bundles the app source, so setup does not download it from GitHub unless you pass `--ref` or the bundle is absent. `--archive FILE` uses a local source archive. Setup still downloads npm packages and the Electron binary. If either download fails or stalls for 60 seconds, setup retries that step with npmmirror and reports the switch.

From source instead:

```bash
git clone https://github.com/guangxiangdebizi/waymark-browser && cd waymark-browser
npm ci && npm run app
```

On a headless Linux box, wrap it: `xvfb-run -a waymark start --foreground`.

**Windows:** If Smart App Control blocks pip's `waymark.exe`, use the Python interpreter that installed the package: `python -m waymark_browser setup`, then `python -m waymark_browser start`. This works for every subcommand without changing the security policy. If Electron downloads are blocked, set `$env:ELECTRON_MIRROR` to a trusted Electron mirror in PowerShell before running setup.

**macOS** (Apple silicon and Intel): install Node.js 22+ first, for example `brew install node`. Homebrew's Python refuses `pip install` outside a virtual environment, so install the CLI with `pipx install waymark-browser` or into a venv; then `waymark setup` and `waymark start` as above. If setup stops with `CERTIFICATE_VERIFY_FAILED` on a python.org Python, run its `Install Certificates.command` once (in `/Applications/Python 3.x/`). The app runs from its build folder rather than as a packaged `.app`, so the Dock shows it as "Electron". Shortcuts use Command: ⌘T / ⌘W new / close tab, ⌘L address bar, ⌘R reload, ⌘[ / ⌘] back / forward, ⌃Tab next tab, ⇧⌘B AI panel, ⌘Q quit; ⌘C / ⌘V / ⌘A / ⌘Z work in pages. Apps started from the Dock (Claude Desktop, for example) do not see your shell's `PATH`: in their stdio config give the full path that `which waymark` prints. An agent's `press` that should select all uses `ControlOrMeta+A` (Command on macOS, Control elsewhere).

### Connect your agent

```bash
# Claude Code
claude mcp add --transport http waymark http://127.0.0.1:9510/mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.waymark]
url = "http://127.0.0.1:9510/mcp"
```

For stdio-only clients:

```json
{ "mcpServers": { "waymark": { "command": "waymark", "args": ["mcp", "--autostart"] } } }
```

For stdio on Windows, use the module entry point if the launcher is blocked. Replace `python` with the interpreter's full path if the MCP client uses a different environment:

```json
{ "mcpServers": { "waymark": { "command": "python", "args": ["-m", "waymark_browser", "mcp", "--autostart"] } } }
```

### Or drive it from the terminal

```bash
waymark open https://example.com     # Opened tab 2
waymark snapshot 2                   # [ref=e1] a "Learn more"
waymark click 2 e1
waymark fill 2 e4=Tom e5=tom@example.com
waymark read 2 --limit 2000          # a long page: --offset N for the next part, --grep WORD for matching lines
waymark audit                        # the ledger, newest last
waymark pause                        # agents are refused until `waymark resume`
waymark --agent codex screenshot 2 --out page.png --max-width 1200   # also works when the app runs elsewhere
waymark tabs --mine                  # only the tabs you opened
waymark read --grep price            # PAGE left out: the tab this session used last
waymark download 2 e9 --out .        # a link's file, brought to this machine (docs/downloads.md)
waymark auth github.com x.com        # signed in? asks each site, not the cookie names (docs/auth-status.md)
waymark passwords                    # desktop protected sign-in settings (docs/protected-login.md)
waymark sessions --of codex          # what each agent did, session by session
waymark stats                        # automation counts, tokens, suggestions
```

After a restart, `waymark auth` (or the `auth_status` tool with no arguments) is the one call to make first: it says, per site, whether the session is still there as the site sees it, and whether Waymark restored its session cookies. Cookie names can mislead: GitHub keeps `logged_in=yes` for a year while the real session cookie ends much sooner.

```text
SITE                  STATE       EXPIRES   HOW
github.com            logged in   in 13d    GET /settings/profile → 200
x.com                 logged out  -         GET /home → 302 /i/flow/login
```

Every command accepts `--json`, and records who ran it (`--agent`, or detected from the agent's environment; `human` in a terminal). PAGE can be left out: the command then uses the tab this agent session used last, and `goto` opens a new tab when there is none.

#### Windows and PowerShell

- **Output is UTF-8 on every console**, so an emoji or a private-use character in a page title no longer raises `UnicodeEncodeError`. If the program that reads the output decodes it with the console code page (GBK, cp1252...), add `--ascii` or set `WAYMARK_ASCII=1`: JSON then comes with `\uXXXX` escapes and decodes the same everywhere. In Python, read it with `subprocess.run(..., encoding="utf-8")`. An explicit `PYTHONIOENCODING` is respected; characters it cannot hold are escaped.
- **No JSON quoting needed.** PowerShell drops the inner quotes of `'{"page": 2}'`, so `waymark call` also takes its arguments as `key=value`, typed by the tool's schema, or from a file:

```powershell
waymark call wait page=2 ms=6000                     # page and ms are numbers in the schema
waymark call act kind=fill fields.e4=Tom fields.e5=tom@example.com   # dotted keys nest
waymark call read page=2 grep==2026                  # == keeps the value as text
'{"page": 2, "ms": 6000}' | Out-File args.json       # UTF-16 or UTF-8, with or without BOM
waymark call wait --args-file args.json              # or '@args.json' (quoted: @name is splatting in PowerShell)
waymark type --ref e4 --text-file message.txt        # long text, quotes or several lines
waymark batch --file steps.json                      # JSON step arrays too (also scripts --save NAME --file)
waymark eval 3 --file script.js                      # quotes inside a script; files may be UTF-8 or UTF-16 (--file - reads stdin)
```

- **Two Waymarks after an update?** The CLI uses `--url`, `$WAYMARK_URL` or port 9510; an MCP client keeps the URL it was registered with. `waymark doctor --mcp-endpoint http://127.0.0.1:9510/mcp` (the URL from `claude mcp get waymark`) checks, read only, that both reach the same process and prints how to align them; it stops and re-registers nothing.
- **Exit codes** say what went wrong: 2 bad arguments or no tab given, 4 paused by the user, 5 tab closed or unknown, 6 stale ref, 7 connection lost, 1 anything else. A `hint:` line on stderr says what to do next.

See [`cli/README.md`](cli/README.md) for every command.

UI language does not change website content, user input, raw audit records or MCP fields. CLI commands and diagnostics remain in English. See [localization](docs/localization.md) to add or edit translations.

## Build it with us

Waymark Browser is MIT-licensed and built in the open. Three ways in:

1. **Use it:** run `waymark demo` and open a [trial report](https://github.com/guangxiangdebizi/waymark-browser/issues/new?template=trial-report.yml) wherever it got stuck.
2. **Write a plugin:** pointer paths, typing cadence, pacing, idle behaviour, CAPTCHA OCR and clipboard are slots for your own model in JavaScript or any language ([docs/plugins.md](docs/plugins.md)).
3. **Code:** every [ROADMAP](ROADMAP.md) item has a design note; [`good first issue`](https://github.com/guangxiangdebizi/waymark-browser/labels/good%20first%20issue) items are scoped small. Comment to claim one; see [CONTRIBUTING.md](CONTRIBUTING.md).

Thanks to @boommelon and @kadou111 for the issues and fixes that shaped 0.6–0.7.

## MCP tools

| Tool | Purpose |
|---|---|
| `name_session` | Label the agent session (and optionally declare `agent` and `window`); the name is attached to every ledger entry |
| `whoami` | How Waymark identifies this caller |
| `screenshot` | Save a tab's screenshot to the trace folder (or return it inline); `maxWidth` captures it smaller |
| `stats` | Per-agent work, automation counts, token estimates and suggestions |
| `report_usage` | Report the model tokens the session spent, shown next to Waymark's estimates |
| `tabs` | list / new / active / close; tabs an agent opened (also through an action) show `openedBy`; `mine: true` lists only the caller's; `profile` opens a tab in a profile, or lists only its tabs |
| `navigate` | url / back / forward / reload; returns any detected challenge; `profile` opens the address as that profile |
| `profiles` | Use `action: "configure"` to update a named profile ([live updates](docs/profiles.md#live-updates)). The browser profiles: separate cookies, storage and proxy per account, so one site can be signed in with several accounts side by side ([docs](docs/profiles.md)); proxies per profile and rules by host ([docs](docs/proxy.md)) |
| `snapshot` | Elements a person can see, with refs (`e1`, `e2`, ...), labels and state (selected option, checked, `filled value="..."`; secret fields only `filled`). Icon buttons and image links without a name get an inferred one, e.g. `"(icon: search)"`. Elements inside frames when the page has none of its own or a challenge is open; on a verification page, `challenge` with the next step |
| `read` | Visible text or rendered HTML. Page through long results with `offset` and `limit`; the response includes `totalLength` and, when truncated, `nextOffset`. With no main-document text, reads its frames |
| `grep` | Find matching snapshot lines with refs (`over: "ax"`) or visible text (`over: "content"`). Supports regex, case, context and a match limit; returns the total before the limit |
| `upload` | Select files from the server's [allowed upload roots](docs/security.md) using an input/button ref or complete a pending picker. An empty list clears it; the default total limit is 2 GiB (`uploads.maxBytes` in the base config or settings file) |
| `diff` | Compare this tab with its last capture; returns added, removed and changed lines with refs, or a full snapshot if there is no baseline |
| `tab_groups` | List groups; rename, recolor, collapse or expand your task group; move your tabs into or out of it |
| `save_skill`, `list_skills`, `mark_skill_run` | Save a task's reusable steps as `skills/<name>/SKILL.md`, look up saved skills and record their use |
| `pdf` | Print a tab to a PDF in the server downloads directory; returns the path and byte size |
| `windows` | List desktop browser windows; open a one-tab window and close windows created by your task. Returns `UNSUPPORTED` in Chromium server mode |
| `history` | Search recorded HTTP(S) visits by title, URL or time range, newest first. Defaults to this task; `scope: "all"` requires cross-task access |
| `act` | click, fill, select, type, paste, copy, press, scroll, hover by ref, and drag (ref to ref, by `dx`/`dy`, or between viewport points; refs inside frames too); pointer and keyboard run locally, and the result lists what appeared, disappeared or changed, and any tab the step opened (`opened`) |
| `wait` | Text, CSS selector or duration (max 30 s) |
| `evaluate` | Run JavaScript in a page; off unless the owner allows page scripts ([docs](docs/page-scripts.md)) |
| `download` | Fetch a file by URL or link ref with the tab's cookies into an isolated folder, within size and time limits; never opened; read back in parts ([docs](docs/downloads.md)) |
| `auth_status` | Signed in or not, per site, as the site itself answers: one GET with the site's cookies outside every tab (recipes for GitHub, Google, X, Claude, and, unverified so far, Bilibili, Xiaohongshu, Douyin, Zhihu and Taobao; add your own), or cookie metadata only; never cookie values; per profile ([docs](docs/auth-status.md)) |
| `challenge` | Inspect or advance OCR → AI → human challenge jobs |
| `audit` | Read the ledger and the snapshot behind any action |
| `capabilities` | Registered local providers (pointer, keyboard, clipboard, OCR) with versions and data-egress flags |

## How it fits together

```text
AI agent ──MCP──▶ Waymark runtime ─────────────▶ Electron WebContentsView tabs
                    │  BrowserRuntime   snapshots, refs, actions, pause lease
                    │  ChallengeBroker  detect → ddddocr → AI budget → human
                    │  Capability slots pointer · keyboard · CAPTCHA/OCR · clipboard, built-in or plugin
                    └  AuditLog         events.jsonl + hashed snapshots → side panel & /audit
```

The Electron shell owns the window, tabs and side panel. The runtime drives tabs through Playwright's Electron channel. The same runtime can also drive a stock Chrome profile (`npm run dev`) as a reference adapter. Design notes are in [`docs/`](docs) (Chinese): [architecture](docs/architecture.md), [requirements](docs/requirements.md), [desktop app](docs/desktop-app.md), [BrowserOS neo compatibility](docs/neo-compatibility.md) and the [design review](docs/design-review.md).

For the desktop and Chromium server commands and capabilities, see [Quickstart: Desktop app and Chromium server](docs/quickstart/README.md#desktop-app-and-chromium-server).

## Configuration

| Setting | Where |
|---|---|
| Port, default profile, and audit directory | `config/electron.json` for the desktop app, `config/development.json` for the Chromium server |
| Owner overrides shared by both modes, such as OCR budget, pacing, and audit screenshots | `config/local.json` |
| Runtime settings, including current providers, site exceptions, page scripts, profiles, and start-page shortcuts | The configured `settingsFile`: `data/electron-settings.json` for the desktop app, `data/settings.json` for the Chromium server; values here take precedence. The desktop app also reads `data/settings.json` first as a fallback; a profile name in both uses the desktop entry, and changes are written only to `settingsFile` ([profiles](docs/profiles.md#live-updates)) |
| `WAYMARK_PORT`, `WAYMARK_PYTHON`, `WAYMARK_CONFIG`, `WAYMARK_ELECTRON_ARGS` | Environment |

Example start-page shortcuts in `data/settings.json`:

```json
{ "home": { "quickLinks": [ { "name": "Docs", "url": "https://docs.example.com", "color": "#0c8484" } ] } }
```

Typing is human-paced everywhere by default. For your own sites without bot checks, list them (URL substring or
`/regex/`) to type with the fast keyboard there; text is still typed key by key:

```json
{ "browser": { "fastInputSites": ["intranet.example.com", "/^http:\\/\\/localhost:3000\\//"] } }
```

## Responsible use

Waymark exists to take repetitive, low-value work off people on sites they are allowed to automate. Local OCR covers simple text-image challenges, and input models make automated sessions behave consistently. Neither is a guarantee against any particular site's bot protection. Respect each site's terms. When a challenge needs a person, Waymark stops and asks you. A `resolved_unverified` challenge only means that stage ended, so verify the business result before continuing.

The control API listens on `127.0.0.1` only. It refuses cross-origin and non-JSON writes so that other web pages cannot toggle settings.

## Status

Early but used daily. Implemented: the desktop shell, the MCP tools above, pluggable pointer, keyboard, pacing and idle models, the isolated clipboard, the challenge pipeline, the ledger, the CLI and an eight-language UI. Next slots: scrolling, and slider or click-order challenge solvers. Planned: installers and auto-update, a full accessibility tree and iframe refs, file upload and download, screenshots, a password vault and profile import, and a tamper-evident ledger.

## Development

```bash
npm ci
npm run build && npm test          # unit tests
npm run app                        # launch the desktop app
npm run test:electron              # end-to-end against the running app
npm run test:idle                  # idle behaviour and restore against headless Chrome
cd cli && python -m unittest discover -s tests
```

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
