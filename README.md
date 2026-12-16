<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
<div align="center">

<img src="docs/images/logo.svg" width="76" alt="Waymark Browser">

# Waymark Browser

**A desktop browser your coding agent drives — and you can take over anytime.**

Claude Code, Codex or Cursor works inside a real window.<br>
Press **Pause AI** to take the same tab, fix what went wrong, hand it back, and trace every step to its exact page snapshot.

[![PyPI](https://img.shields.io/pypi/v/waymark-browser.svg?color=5b5bd6)](https://pypi.org/project/waymark-browser/)
[![CI](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml/badge.svg)](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2b7489)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022-3c873a)](https://nodejs.org)
[![Languages](https://img.shields.io/badge/UI-8%20languages-555)](docs/localization.md)

**English** · [简体中文](README.zh-CN.md)

[Why Waymark](#why-waymark) · [Workbench](#the-workbench) · [Benchmarks](#benchmarks) · [Quick Start](#quick-start) · [MCP & CLI](#mcp--cli) · [Configuration](#configuration--architecture) · [Security](#security--responsible-use)

</div>

<p align="center">
  <img src="docs/images/handoff-4steps-en.png" width="920" alt="Four steps on Windows: Claude Code fills a mock QA ticket and the tab carries an AI badge, a person pauses it and its next write is refused, the person changes Severity in the same tab, then finds the fill step with its snapshot and SHA-256 in the Agent manager">
</p>
<p align="center"><sub>Four steps in one real window: Claude Code fills a mock QA ticket → you press Pause AI and its next write is refused → you edit Severity in the same tab → inspect the action, basis snapshot and SHA-256 in the ledger.</sub></p>

```bash
pip install waymark-browser && waymark setup && waymark start
waymark demo        # opens a local mock QA ticket for a scripted agent; you take over
```

<p align="center">
<a href="docs/quickstart/README.md#run-the-local-demo"><b>▶ Run the local demo</b></a> ·
<a href="docs/quickstart/windows-claude-code.md">Windows + Claude Code</a> ·
<a href="docs/quickstart/windows-codex.md">Windows + Codex</a> ·
<a href="docs/quickstart/macos-claude-code.md">macOS + Claude Code</a> ·
<a href="docs/quickstart/macos-codex.md">macOS + Codex</a>
</p>

---

## Why Waymark

- **Automation first, AI second, people last**: pointer trajectories, human-paced typing, settling, isolated clipboard and local `ddddocr` CAPTCHA solving run inside the browser at zero token cost. Your agent only makes decisions; you step in only when both give up.
- **Multi-engine routing with clean protocol stealth**: drive native Electron tabs alongside Chrome, Edge, Chromium or Firefox through a zero-`Runtime.enable` CDP proxy (`StealthCdpProxy`), with zero DOM mutations when targeting elements via `batch` and `expect`.
- **Built for concurrent agents & isolated profiles**: run Claude Code, Codex, Cursor and scripts side by side. Separate cookies, storage and static proxy rules per profile, with fair `InputLanes`, `NavigationGate`, engine sharding and self-healing tab hygiene.
- **Every automation step is a pluggable slot**: swap pointer movement, typing cadence, reaction pacing, idle behaviour, OCR, clipboard — or v0.10 small-model slots (content/risk discriminators, policy SLM) — with JS or Python providers, and export redacted SFT/DPO traces.
- **Full traceability & Adaptive UI**: every click, fill and read records who ran it, which provider executed it, and the SHA-256 of the page snapshot it acted on. Switch between **Simple**, **Standard** and **Pro Fleet** workspace presets — or let your agent adjust the UI live via `ui_config`.
- **Local-first & MIT open source**: runs on your own machine, listens only on `127.0.0.1`, wraps page content in nonce-tagged untrusted markers, and keeps your data and sessions under your control.

<details>
<summary><b>How Waymark compares with Playwright MCP, browser-use and cloud agent browsers</b></summary>

<br>

| | Playwright MCP / DevTools | browser-use | Cloud Agent Browsers | **Waymark Browser** |
|---|---|---|---|---|
| **Human takeover** | Headless or awkward window fights | Manual pause, no shared cockpit | Remote stream, high latency | **Native desktop window · Pause AI lease · same-tab handoff** |
| **Token efficiency** | Full accessibility/DOM every step | Screenshot + DOM loop | Remote loop | **Incremental `snapshot`/`read`, `batch`/`expect`, distilled `scripts` (up to −98% tokens)** |
| **Local automation layer** | Raw clicks & instant typing | Programmatic input | Vendor-controlled | **Pluggable pointer, typing, pacing, idle & multi-frame `ddddocr` at 0 token cost** |
| **Multi-agent provenance** | None | Single-agent log | Vendor cloud logs | **Per-agent / session / tab ledger with basis snapshot SHA-256 & Insights dashboard** |
| **Multi-engine & profiles** | Single browser context | Single Chromium | Vendor cloud Chrome | **Electron + Chrome / Edge / Chromium / Firefox · isolated profiles & static proxy/PAC** |
| **Where data lives** | Local | Local | Vendor cloud | **100% local on your machine · MIT open source** |

<sub>Comparison reflects publicly documented defaults. Waymark is an independent MIT project.</sub>

</details>

---

## The Workbench

Waymark pairs a **real desktop browser window** (native tabs, omnibox, shortcuts, real-time AI side panel, floating co-pilot handoff pill) with a **multi-agent web console** at `/home` — available in **8 languages** (English, 简体中文, 日本語, 한국어, Español, Français, Deutsch, Português) with Light and Dark themes.

<table>
  <tr>
    <td width="50%"><img src="docs/images/v010/en/console-home.png" alt="Console Home: active AI tasks, time and token savings banner, and Needs you human-handoff cards"></td>
    <td width="50%"><img src="docs/images/v010/en/console-history-dark.png" alt="Dark mode History: every task across Claude Code, Codex, Cursor and VS Code with one-click Make it a skill"></td>
  </tr>
  <tr>
    <td><sub><b>Home & Human Handoff</b>: live agent tasks, saved-token summary, and one-click <i>Take over / Done</i> cards when a site needs you.</sub></td>
    <td><sub><b>Dark Mode · Multi-Agent History</b>: browse every session across Claude Code, Codex, Cursor and VS Code, or save any workflow as a skill.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/v010/en/console-insights.png" alt="Insights dashboard: AI steps, success rate, browser I/O tokens, local zero-token automation counts and activity heatmap"></td>
    <td width="50%"><img src="docs/images/v010/en/console-settings.png" alt="Adaptive UI settings: Simple, Standard and Pro Fleet presets, toolbar modes and multi-tab focus protection"></td>
  </tr>
  <tr>
    <td><sub><b>Insights Dashboard</b>: action success rate, estimated browser vs. saved tokens, local zero-token automation counts and activity heatmaps.</sub></td>
    <td><sub><b>Adaptive UI & Ergonomics</b>: switch between <i>Simple</i>, <i>Standard</i> and <i>Pro Fleet</i> presets, protect active focus, or let agents adjust live via MCP.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/v010/en/console-plugins.png" alt="Automation plugins: switchable JS/Python providers for pointer trajectory, keyboard, pacing, idle behaviour, OCR and clipboard"></td>
    <td width="50%"><img src="docs/images/en/main.png" alt="Live Electron window: real browser tab alongside the AI activity side panel and Pause AI lease control"></td>
  </tr>
  <tr>
    <td><sub><b>Pluggable Capability Slots</b>: hot-swap built-in or custom JS/Python models for pointer, keyboard, pacing, idle, OCR and clipboard.</sub></td>
    <td><sub><b>Desktop Shell + Live Side Panel</b>: watch every step as it happens, inspect pending challenges, or press <i>Pause AI</i> to freeze all writes.</sub></td>
  </tr>
</table>

<p align="center"><sub>Console screenshots show the v0.10.0 interface running on its built-in sample dataset (<code>/home?mock=1</code>).</sub></p>

<details>
<summary><b>1. Automation first → AI second → People last (including multi-frame CAPTCHAs)</b></summary>

<br>

Most agent browsers send every wait, scroll and retry to the LLM. Waymark puts a **deterministic local automation layer** in front of your model:

| Stage | Who handles it | What happens |
|---|---|---|
| **1. Automation** | The browser itself, locally at 0 token cost | Bézier pointer paths, human-paced typing, settling, scroll-into-view, isolated clipboard, local `ddddocr` on text, animated, slider and click-in-order CAPTCHAs, structural OTP vs. challenge classification |
| **2. AI** | Your agent, with a bounded retry budget | High-level decisions: which element to act on, what to fill, and recovering from challenges local OCR could not clear |
| **3. People** | You, only when both give up | Hard CAPTCHAs, sign-ins and approvals. Automation freezes on the tab; once you click **Done**, the task resumes from its checkpoint |

**Multi-frame CAPTCHA handling**: many challenges hide their answer from a single screenshot — slider gaps appear only while holding the handle, click-in-order prompts play one character at a time, and codes blink across frames. Waymark samples frames, holds the slider handle to diff before/after, orders played prompts, composites blinking frames, and routes them to `ddddocr` (`classification`, `detection`, plus shape fallback). Drags accelerate smoothly, overshoot a few pixels, and pull back. The ledger records frame count and method — never the answer.

</details>

<details>
<summary><b>2. Pluggable capability slots & small-model ecosystem</b></summary>

<br>

Every step in the automation layer is a **capability slot** with a built-in default and hot-swappable JS or external-process (Python, Rust, Go…) providers. Plugins only compute results (coordinates → path, image → text); Waymark executes them, so plugins never touch cookies or DOM. A failing or timed-out plugin falls back cleanly to the built-in default.

| Slot | Built-in | Bring your own |
|---|---|---|
| **Pointer movement** | Curved Bézier path | [Minimum-jerk + Fitts-law](examples/plugins/pointer-minimum-jerk.mjs), [Python WindMouse](examples/plugins/pointer_model.py), or a model trained on mouse traces |
| **Keyboard** | 5-tier human typing (hold time, flight gaps, word pauses, corrected typos) | Custom cadence provider, `action.keyboard.burst`, or `action.keyboard.fast` |
| **Pacing** | Human reaction & reading window (waits only when AI replies faster than a human) | [Fixed think time](examples/plugins/pacing-fixed.mjs) or custom reaction model |
| **Idle behaviour** | Adaptive reading, resting, scrolling & safe link glances (fully undone before next step; never leaves checkout/login/forms) | [Line-by-line reader](examples/plugins/idle-reader.mjs) or `idle.drift` (hover only) |
| **CAPTCHA OCR** | Local `ddddocr` worker (lazy warm + idle unload) | [Any external OCR or fine-tuned solver](examples/plugins/ocr_solver.py) |
| **Clipboard** | Isolated per-session virtual clipboard (never touches your OS clipboard) | System clipboard switch or custom provider |
| **Small-model slots (v0.10)** | Rule/heuristic defaults | [Content discriminator](examples/plugins/content-discriminator.mjs), [risk discriminator](examples/plugins/risk-discriminator.mjs), [policy SLM](examples/plugins/browser-policy-slm.py) + redacted SFT/DPO trace export via `traces` |

See [docs/plugins.md](docs/plugins.md) for the full plugin contract.

</details>

<details>
<summary><b>3. Multi-engine routing, isolated profiles & static proxy rules</b></summary>

<br>

- **Dynamic multi-engine pool**: run individual profiles or host rules in **Electron**, native **Chrome**, **Edge**, **Chromium**, or **Firefox** side by side.
- **Zero-`Runtime.enable` CDP proxy (`StealthCdpProxy`)**: blocks console-stack automation probes across Chromium-family engines while keeping full Playwright actions, cross-origin frames and local file uploads intact.
- **Isolated browser profiles**: declare named profiles in settings so multiple accounts on the same site stay signed in side by side with separate cookies, `localStorage`, IndexedDB, cache, Service Workers and per-profile static proxies (`http://`, `https://`, `socks5://`, `direct`, `system`) or host-based PAC rules. Proxied profiles automatically enforce WebRTC privacy (`disable_non_proxied_udp`).
- **Scope note**: this open-source edition keeps manual/static proxy configuration and does **not** include managed multi-proxy subscription pools, automatic egress rotation, or per-profile device fingerprint spoofing — all profiles present the host machine's real browser environment. See [docs/profiles.md](docs/profiles.md) and [docs/proxy.md](docs/proxy.md).

</details>

<details>
<summary><b>4. High-concurrency shell, Adaptive UI & self-healing hygiene</b></summary>

<br>

- **30-agent responsive shell**: per-tab `InputLanes` + shared focus/clipboard lane, fair per-bucket `NavigationGate`, commit-first `ReadinessWaiter`, async crash-safe `AuditWriter`, `LaunchGate` bounded cold starts, `userDataLock` process locks, and optional multi-process engine sharding (`engine.shards`).
- **3-stage resource hygiene**: background `ResourceReconciler` prunes orphan pages and DevTools targets (stage 1), parks leaking profile contexts into lazy tabs (stage 2), and restarts over-budget shards (stage 3). Idle profiles can also be parked on demand (`waymark profiles --park NAME`) and wake transparently on their next read.
- **Adaptive UI & zero-privacy insights**: choose **Simple**, **Standard** or **Pro Fleet** workspace presets, toggle individual modules, switch toolbar density and focus protection, or customize live via the `ui_config` MCP tool without reload. Optional local behavior insights count only UI clicks (never URLs, titles or page content) to suggest decluttering unused panels.

</details>

<details>
<summary><b>5. Protected desktop sign-in, co-pilot handoff & multi-agent provenance</b></summary>

<br>

- **Protected desktop sign-in (`passwords`)**: opt-in, hardware-sealed local credential vault (`DPAPI` / Keychain / libsecret) with explicit per-account grants and one-shot submit-ref verification — agents never see raw passwords and sites never receive credentials without a matching top-document same-origin POST form. See [docs/protected-login.md](docs/protected-login.md).
- **Co-pilot mirror tabs & signed host handback**: external Chrome/Edge tabs stream a live interactive mirror inside the Electron shell with a floating handoff bar; host orchestrators can also bind Ed25519-signed handback callbacks ([docs/host-login.md](docs/host-login.md)).
- **Every step attributed**: Claude Code, Codex, Cursor, WorkBuddy and CLI scripts are identified by declaration, MCP `clientInfo`, or environment markers — never guessed. Open `/agents` (Ctrl+Shift+M) or `/insights` (Ctrl+Shift+D) to trace Agent → Session → Tab → Step with screenshots and basis snapshot hashes ([docs/provenance.md](docs/provenance.md)).

</details>

---

## Benchmarks

### 1. Human-likeness against a published AI-agent detector

[AgentShield](https://arxiv.org/abs/2610.41181) (IEEE S&P 2027) detects browser agents from form-filling dynamics. We ran the same model (DeepSeek V4.1 Flash) on the paper's benchmark through `browser-use` and through Waymark (10 sessions per form) and scored every session with the paper's detector (**0 = human**, **1 = automated**):

| Metric | Humans (paper) | browser-use | Waymark 0.4.0 | Waymark 0.5.0 |
|---|---:|---:|---:|---:|
| Simple form detector score | 0.03 | 1.00 | **0.00** | **0.00** |
| Dynamic form (22 revealed fields) score | 0.04 | 0.96 | **0.05** | **0.13** |
| Key hold / pointer moves per session (dynamic) | 108 ms / 175 | 11 ms / 0 | 121 ms / 172 | 115 ms / 151 |
| Median reaction time (dynamic) | 3.3 s | 4.8 s | 8.1 s | 6.6 s |

<sub>All Waymark sessions submitted cleanly; remaining reaction gap vs. humans is the LLM round trip. Methodology and raw logs: [docs/benchmark-agentshield.md](docs/benchmark-agentshield.md).</sub>

### 2. Token-saving ablation (`npm run bench:tokens`)

Measured on Waymark's multi-step benchmark workflow ([benchmarks/tokens/results.json](benchmarks/tokens/results.json)):

| Tier | Mode | Tool calls | Response chars | Est. tokens | Reduction vs. L0 | `data-agent-ref` DOM mutations | Duration |
|---|---|---:|---:|---:|---:|---:|---:|
| **L0** | Naive full snapshot/read per step | 16 | 40,501 | 10,126 | — | 22 | 22.7 s |
| **L1** | Incremental delta (`since` / `ifNoneMatch`) | 16 | 21,896 | 5,474 | **−45.9%** | 22 | 17.9 s |
| **L2** | Zero-DOM targeting + `batch` + `expect` | **2** | 824 | **206** | **−98.0%** | **0** | **10.3 s** |
| **L3** | Distilled declarative `scripts` replay | **2** | 874 | **219** | **−97.8%** | **0** | 11.1 s |

---

## Quick start

Requires **Node.js 22+** and **Python 3.9+**. Pick your fastest path:

```bash
# Option A: Python CLI + local ddddocr (recommended)
pip install waymark-browser
waymark setup          # builds the app from bundled source into ~/.waymark/app
waymark start          # launches desktop window; MCP at http://127.0.0.1:9510/mcp
```

```bash
# Option B: One-command npx launcher (installs CLI, ddddocr & app automatically)
npx waymark-browser
```

```bash
# Option C: From source
git clone https://github.com/guangxiangdebizi/waymark-browser.git && cd waymark-browser
npm ci && npm run app
```

Then run `waymark demo` to watch a scripted agent fill a local mock QA ticket and practice taking over mid-run. Nothing is signed in and no data leaves your machine.

<details>
<summary><b>🔌 Connect Claude Code, Codex, Cursor or any stdio MCP client</b></summary>

<br>

**Claude Code (HTTP):**

```bash
claude mcp add --transport http waymark http://127.0.0.1:9510/mcp
```

**Codex (`~/.codex/config.toml`):**

```toml
[mcp_servers.waymark]
url = "http://127.0.0.1:9510/mcp"
```

**Cursor / Claude Desktop / stdio-only clients:**

```json
{ "mcpServers": { "waymark": { "command": "waymark", "args": ["mcp", "--autostart"] } } }
```

**Windows fallback (if Smart App Control blocks `waymark.exe`):**

```json
{ "mcpServers": { "waymark": { "command": "python", "args": ["-m", "waymark_browser", "mcp", "--autostart"] } } }
```

<sub>On macOS, Dock-launched apps do not inherit your shell `PATH`; use the full path printed by `which waymark`.</sub>

</details>

<details>
<summary><b>🌏 Mainland China, Windows, macOS & Linux headless tips</b></summary>

<br>

- **Mainland China**: install the CLI from the Tsinghua PyPI mirror:
  ```bash
  pip install -i https://pypi.tuna.tsinghua.edu.cn/simple waymark-browser
  python -m waymark_browser setup
  python -m waymark_browser start
  ```
  The wheel bundles the app source (no GitHub clone needed unless `--ref` is passed). If npm or Electron downloads stall for 60 s or fail, `waymark setup` automatically retries on `npmmirror`.
- **Windows**: if Smart App Control blocks pip's `waymark.exe`, invoke `python -m waymark_browser <command>` for every subcommand. To override Electron's mirror in PowerShell, set `$env:ELECTRON_MIRROR` before `setup`.
- **macOS (Apple Silicon & Intel)**: install Node.js 22+ (`brew install node`) and install the CLI with `pipx install waymark-browser` or a venv. If python.org Python raises `CERTIFICATE_VERIFY_FAILED`, run `Install Certificates.command` once. Shortcuts use Command (`⌘T`, `⌘W`, `⌘L`, `⌘[`, `⌘]`, `⇧⌘B`); agents selecting all should pass `ControlOrMeta+A`.
- **Headless Linux server**: wrap desktop mode with `xvfb-run -a waymark start --foreground`, or run Chromium server mode directly (`npm run server` — see [desktop vs. server comparison](docs/quickstart/README.md#desktop-app-and-chromium-server)).

</details>

---

## MCP & CLI

Waymark exposes both an **MCP endpoint** (`http://127.0.0.1:9510/mcp` or stdio bridge) and a **full terminal CLI + Python SDK** (`from waymark_browser import WaymarkClient`).

<details>
<summary><b>⌨️ Everyday CLI commands & PowerShell ergonomics</b></summary>

<br>

```bash
waymark open https://example.com                      # Opened tab 2
waymark snapshot 2                                    # [ref=e1] a "Learn more"
waymark click 2 e1
waymark fill 2 e4=Tom e5=tom@example.com
waymark read 2 --limit 2000 --offset 0 --grep price   # paged or filtered read
waymark screenshot 2 --out page.png --max-width 1200  # works over HTTP too
waymark download 2 e9 --out .                         # SHA-256 verified copy
waymark auth github.com x.com                         # live session check (never shows cookie values)
waymark profiles                                      # list profiles, engines and proxy routes
waymark profiles --configure work --proxy direct      # hot-reconfigure a profile
waymark profiles --park work                          # park idle profile to free RAM
waymark passwords                                     # desktop protected sign-in switches
waymark sessions --of codex                           # trace agent → session → step
waymark stats                                         # automation counts, tokens & suggestions
waymark pause / waymark resume                        # take or return the browser lease
```

**Windows PowerShell ergonomics**:
- Every console outputs UTF-8 cleanly (`--ascii` or `WAYMARK_ASCII=1` for GBK/cp1252 pipes).
- No nested JSON quoting needed — pass typed `key=value` pairs or files:
  ```powershell
  waymark call wait page=2 ms=6000
  waymark call act kind=fill fields.e4=Tom fields.e5=tom@example.com
  waymark call read page=2 grep==2026                 # == forces plain string
  waymark type --ref e4 --text-file message.txt       # UTF-8 or PowerShell UTF-16 (--file - reads stdin)
  waymark batch --file steps.json
  ```
- **Two Waymarks after an update?** Run `waymark doctor --mcp-endpoint http://127.0.0.1:9510/mcp` to check read-only whether CLI and MCP hit the same process.
- **Exit codes**: `2` usage / no tab · `4` paused · `5` tab closed · `6` stale ref · `7` connection lost / busy · `1` other failure.

Full CLI & Python SDK reference: [`cli/README.md`](cli/README.md).

</details>

<details>
<summary><b>🧰 Complete MCP tool reference (25+ tools)</b></summary>

<br>

| Category | Tool | Purpose |
|---|---|---|
| **Navigation & Tabs** | `tabs` | `list` / `new` / `active` / `close` with `mine: true` and `profile` scoping |
| | `navigate` | `url` / `back` / `forward` / `reload`; returns detected challenges; profile-aware |
| | `tab_groups` | List, rename, recolor, collapse/expand task tab groups and move tabs |
| | `windows` | List, open and close task-owned desktop windows (desktop mode) |
| | `history` | Search recorded HTTP(S) visits by title, URL or time range |
| **Perception** | `snapshot` | Visible interactive elements with `e1`, `e2` refs, inferred icon names, iframe elements & incremental `{since}` |
| | `read` | Typed visible text or HTML with `offset`/`limit`, `grep`, `{ifNoneMatch}`, and structured outcome classification |
| | `diff` | Compare current tab against its last snapshot (added/removed/changed lines) |
| | `grep` | Search snapshot lines with refs (`over: "ax"`) or visible text (`over: "content"`) |
| | `screenshot` | Save or return inline PNG/JPEG screenshots with `maxWidth` and `fullPage` |
| **Actions & Automation** | `act` | `click`, `fill`, `select`, `type`, `paste`, `copy`, `press`, `scroll`, `hover`, `drag` — zero-DOM semantic targeting + post-action delta |
| | `batch` | Execute multi-step micro-actions with inline `expect` assertions in one round trip |
| | `scripts` | Save, list and replay distilled declarative scripts (`L3` low-token execution) |
| | `wait` | Wait for `text`, `noText`, `selector`, `url` or `ms` (max 30 s) |
| | `upload` / `download` / `pdf` | Scoped file uploads (`uploads.allowedRoots`), cookie-scoped SHA-256 downloads, and PDF export |
| | `evaluate` | Run page JavaScript (off by default unless explicitly enabled by owner) |
| **Auth, Profiles & Challenges** | `profiles` | Inspect, hot-configure (`action: "configure"`) or park (`action: "park"`) isolated profiles |
| | `cookies` / `auth_status` | Per-profile cookie export/import, read-only local browser cookie reuse, and live sign-in checks without exposing values |
| | `challenge` | Inspect or advance local OCR → AI → human verification jobs |
| **Observability & Ecosystem** | `name_session` / `whoami` | Label agent session (`agent`, `session`, `window`) and verify caller identity |
| | `audit` / `stats` / `report_usage` | Query action ledger & basis snapshots, view automation/token savings, report real model spend |
| | `save_skill` / `list_skills` / `mark_skill_run` | Capture reusable browser procedures as `skills/<name>/SKILL.md` |
| | `capabilities` / `plugins` / `traces` | Inspect/switch capability providers and export redacted SFT/DPO interaction traces |
| | `ui_config` | Inspect or update Adaptive UI presets, modules and layout live without reload |

</details>

---

## Configuration & architecture

Waymark merges settings in predictable layers: base mode config → shared `config/local.json` → runtime `settingsFile` → environment variables.

<details>
<summary><b>🏗️ Architecture overview</b></summary>

<br>

```text
AI Agent (Claude Code / Codex / Cursor / CLI)
   │  MCP over HTTP (127.0.0.1:9510/mcp) or stdio bridge
   ▼
Waymark Runtime ──────────────────────────────────────────────────────────┐
   ├── BrowserRuntime    snapshots, zero-DOM targeting, InputLanes,       │
   │                     NavigationGate, pause lease, ResourceReconciler  │
   ├── ExternalEngines   Electron WebContentsView + Chrome / Edge /       │
   │                     Chromium / Firefox via StealthCdpProxy           │
   ├── ChallengeBroker   structural detect → local ddddocr → AI → human   │
   ├── Capability Slots  pointer · keyboard · pacing · idle · OCR ·       │
   │                     clipboard · small-model discriminators (plugins) │
   ├── AuditWriter       crash-safe events.jsonl + hashed snapshots       │
   └── Console & Shell   /home · /agents · /insights · Adaptive UI SSE    │
                                                                          ▼
                                               Native Desktop Window or Headless Shards
```

Design notes: [architecture](docs/architecture.md) · [desktop app](docs/desktop-app.md) · [memory & hygiene](docs/memory.md) · [rollout routing](docs/rollout-routing.md) · [design review](docs/design-review.md).

</details>

<details>
<summary><b>⚙️ Configuration files, fast-input sites & environment variables</b></summary>

<br>

| Setting | Where |
|---|---|
| Port, default profile, audit directory | `config/electron.json` (desktop) · `config/development.json` (Chromium server) |
| Shared owner overrides (OCR budget, pacing, audit screenshots, `uploads.allowedRoots`) | `config/local.json` |
| Runtime settings (active providers, profiles, proxy rules, UI config, start-page quick links) | `data/electron-settings.json` (desktop, falls back to `data/settings.json`) · `data/settings.json` (server) |
| Runtime overrides | `WAYMARK_PORT` · `WAYMARK_CONFIG` · `WAYMARK_PYTHON` · `WAYMARK_CHROME` · `WAYMARK_ELECTRON_ARGS` · `WAYMARK_LANG` |

**Fast typing on your own sites** (human-paced typing is default everywhere; list URL substrings or `/regex/` for sites without bot checks):

```json
{ "browser": { "fastInputSites": ["intranet.example.com", "/^http:\\/\\/localhost:3000\\//"] } }
```

**Start-page shortcuts** in `data/settings.json`:

```json
{ "home": { "quickLinks": [{ "name": "Docs", "url": "https://docs.example.com", "color": "#0c8484" }] } }
```

</details>

---

## Security & responsible use

- **Localhost-only control surface**: the HTTP/MCP server listens only on `127.0.0.1` and rejects cross-origin and non-JSON writes so web pages cannot tamper with settings.
- **Untrusted page content stays data**: every page-derived tool output is wrapped in nonce-tagged `UNTRUSTED_PAGE_CONTENT` markers; password values never enter snapshots; fill values and OCR answers never reach the audit ledger.
- **You keep the kill switch**: press **Pause AI** in the window (or `waymark pause`) to immediately refuse every agent read and write until you resume.
- **Respect site terms**: Waymark automates repetitive work on sites you are authorized to use. Local OCR and human-paced input make automation consistent; neither guarantees bypassing any site's protections. Always verify outcomes after `resolved_unverified`.

<details>
<summary><b>🔒 Local storage, protected sign-in & data deletion</b></summary>

<br>

- Everything Waymark stores stays on your machine (profiles, audit ledger, optional screenshots, local UI counters). See [docs/local-data.md](docs/local-data.md) for exact paths and one-step cleanup.
- Protected desktop sign-in is opt-in, stores credentials sealed with OS key protection, never prints secrets to CLI/MCP/logs, and fails closed on form or origin mismatch ([docs/protected-login.md](docs/protected-login.md)).
- File uploads are strictly constrained to `uploads.allowedRoots`; downloads are hashed (SHA-256), never auto-executed, and quarantined if flagged by a configured scanner ([docs/downloads.md](docs/downloads.md), [docs/security.md](docs/security.md)).

</details>

---

## Build it with us

Waymark Browser is MIT-licensed and developed in the open:

1. **Try it**: run `waymark demo` and file a [trial report](https://github.com/guangxiangdebizi/waymark-browser/issues/new?template=trial-report.yml) anywhere it stumbled.
2. **Write a plugin**: plug your own JS or Python models into pointer, keyboard, pacing, idle, OCR, clipboard or small-model slots ([docs/plugins.md](docs/plugins.md)).
3. **Contribute**: check the [Roadmap](ROADMAP.md) and [`good first issue`](https://github.com/guangxiangdebizi/waymark-browser/labels/good%20first%20issue) list; see [CONTRIBUTING.md](CONTRIBUTING.md).

Thanks to @boommelon and @kadou111 for the issues and fixes that helped shape Waymark.

<details>
<summary><b>🛠️ Development & test commands</b></summary>

<br>

```bash
npm ci
npm run build && npm run lint:arch && npm run lint:size
npm test                           # TypeScript unit tests
npm run app                        # launch desktop app
npm run test:electron:isolated     # isolated Electron MCP end-to-end test
npm run test:profiles              # multi-profile & proxy routing E2E
npm run bench:tokens               # reproduce L0–L3 token ablation benchmark
cd cli && python -m unittest discover -s tests -v
```

</details>

---

[Changelog](CHANGELOG.md) · [CLI & SDK](cli/README.md) · [Plugins](docs/plugins.md) · [Profiles](docs/profiles.md) · [Proxy](docs/proxy.md) · [Protected Sign-In](docs/protected-login.md) · [Local Data](docs/local-data.md) · [MIT License](LICENSE)
