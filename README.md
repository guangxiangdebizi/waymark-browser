<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
<div align="center">

<img src="docs/images/logo.svg" width="76" alt="Waymark Browser">

# Waymark Browser

**A desktop browser for people who work with Claude Code, Codex or scripts.**<br>
Watch an agent fill a form, take over the same tab to fix a field, then hand it back.<br>
You can also track changes on public pages without writing code.

[![PyPI](https://img.shields.io/pypi/v/waymark-browser.svg?color=5b5bd6)](https://pypi.org/project/waymark-browser/)
[![CI](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml/badge.svg)](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-2b7489)](LICENSE)

**English** · [简体中文](README.zh-CN.md) · [Docs](docs/README.md) · [What you can do](#what-you-can-do) · [What's new in 0.46.0](docs/releases/v0.46.0.md) · [From 0.10](#from-010-to-0402) · [Upgrade from 0.10](#upgrading-from-0100) · [Measurements](#measurements) · [Limits](#limits-and-responsible-use)

</div>

You need **Python 3.9+**, **Node.js 22.13+ with npm** and a desktop session. Run these two lines in a terminal.

```bash
pip install waymark-browser && waymark setup && waymark start
waymark demo
```

On a Mac you need neither. [One line installs Waymark](docs/quickstart/macos.md) and puts its icon in Applications.

A script fills a local test ticket without submitting it. No sign-in or model account is needed. Click **Take over** under the page, change **Severity**, then press Enter in the terminal. The next attempt to edit the title should return `HUMAN_TAKEOVER`. Type `q` to quit the demo and click **Hand back**.

[Quickstart](docs/quickstart/README.md) · [Waymark Range](https://github.com/guangxiangdebizi/waymark-range) compares what a test website sees in Waymark and ordinary Chrome.

<details>
<summary><b>First install, pipx and Windows PowerShell</b></summary>

The Python wheel includes the app source. `waymark setup` downloads dependencies and Electron, then builds the app locally. After setup, use `waymark start` to open it again. Run `waymark doctor` if it fails.

- In a managed Python environment, use a virtual environment or replace the pip command with `pipx install waymark-browser`.
- In shells without `&&`, run the commands separately. If Windows blocks the launcher, use the same Python that installed the package, for example `python -m waymark_browser setup` and `python -m waymark_browser start`.
- For a server without a display, see [desktop and headless options](docs/quickstart/README.md#desktop-app-and-chromium-server).

</details>

---

## Why this is open source

When I share a browser with an AI agent, I want to know what it did and when I can take over. Opening Waymark is my contribution to network security, AI security and data security worldwide. I hope countries, companies, other organisations and individuals can each use a piece of it to strengthen their own security infrastructure, by whatever degree fits them. I firmly believe in open source as cooperation in which everyone gains: you can build on my work, and I can learn from what you change. If this resonates with you, wherever you are and whatever you work on, come and make progress together with me.

| Who | What you can do with Waymark Browser |
| --- | --- |
| A company using browser agents | Enable token mode and [limit an agent's token](docs/access.md) to read access in one work profile. |
| A website operator or defender | [Find a refused request](docs/network-record.md) and inspect the response your site returned. |
| A privacy or data protection team | [Compare two visits](docs/network-record.md) to see which fields went to a recipient on only one visit. |
| A researcher or teacher | [Pause a mock ticket exercise](docs/quickstart/README.md) and show the class what happens on the agent's next write. |
| A public body | [Review a session](docs/provenance.md) step by step, down to the page snapshot behind a decision. |
| Someone on their own computer | Choose [Ask me first](docs/protected-login.md) before an agent uses a saved sign-in. |

For non-sensitive feedback, [open an issue](https://github.com/guangxiangdebizi/waymark-browser/issues) or join [Discussions](https://github.com/guangxiangdebizi/waymark-browser/discussions). See [Contributing](CONTRIBUTING.md) for the local demo and how to propose a change.

## What you can do

**Run a script with or without a model.** Open the [Assistant](docs/assistant.md) to connect a model or [add a script](docs/mounting.md) directly in Automations. Enter “every weekday at 8:30” and check the preview. You can also [schedule a single run](docs/scheduled-workflows.md), wait for another job to finish or watch a folder for new files.

**Choose how much help to see.** Settings → General → Page guidance is independent of the layout preset. Automatic guidance folds a page's introduction after repeated visits. The information button brings it back. Select always shown or always collapsed to override it. The behavior history stays on this Waymark installation.

**Work with Claude Code or Codex in a real window.** Open **Connected agents** in the console at `http://127.0.0.1:9510/home`. Connect your client and ask it to fill a draft. When it needs help, choose **Take over** on Home to work in that tab, then **Done** to hand it back. **Pause all AI** in the side panel, or `waymark pause`, stops automation across the browser.

<p align="center"><img src="docs/images/handoff-4steps-en.png" width="920" alt="Claude Code fills a sample ticket. A person takes the tab over, changes Severity and checks the fill step in Agent manager."></p>

**More AI apps.** Search [Connected agents](docs/client-setup.md) for QwenWork, Cherry Studio, Gemini CLI, Kimi Code CLI, LM Studio and other clients. The directory distinguishes a saved configuration from an active task.

<details>
<summary><b>Connect manually over Model Context Protocol (MCP)</b></summary>

Run the command for your client. If Waymark printed another port at startup, use that port here.

```bash
# Claude Code
claude mcp add --transport http --scope user waymark "http://127.0.0.1:9510/mcp?profile=extended"
# Codex
codex mcp add waymark --url "http://127.0.0.1:9510/mcp?profile=extended"
```

For a client that uses standard input and output, set the command to `waymark` and the arguments to `["mcp", "--autostart", "--profile", "extended"]`. The optional `waymark install-skills` command copies [usage instructions](skills/waymark-browser/SKILL.md) to supported clients.

[Try the ticket with your own agent](docs/quickstart/README.md#let-your-own-agent-fill-the-ticket). After you hand control back, ask the agent to take a fresh snapshot. Interrupted calls do not restart, and part of an action may already have reached the site.

</details>

**Keep several accounts signed in side by side.** Under **Accounts → New account**, make a [profile](docs/profiles.md) for each account. Each has separate cookies and site storage. Choose the device details it reports, such as screen size and language, and give it its own proxy. Before signing in, check **Settings → Saved sign-ins**. By default Waymark can save passwords and let agents reuse them without asking.

<details>
<summary><b>Choose a proxy, check a route or move between computers</b></summary>

Use a fixed proxy or add a subscription to a [managed pool](docs/proxy.md#the-proxy-pool). Pick a specific node or let Waymark choose one. Automatic and regional assignments support rotation. You can enable failover within a region. Public lists are for profiles that keep no sign-ins.

Under **Accounts → Network rules**, choose **Try an address** to see which rule applies without visiting the site. [Network rules](docs/network-rules.md) affect Waymark traffic only. To use one profile on another computer, turn on [encrypted sync](docs/sync.md) with storage you control.

<img src="docs/images/v040/en/network.png" width="820" alt="Proxy pool showing nodes, latency and accounts using each node, with demo data">

</details>

**Collect public data on a schedule.** In **Automations**, choose from five [ready-made strategies](docs/strategies.md) for hot lists, accounts and posts, keywords, prices or page changes. To follow one section of a notice, give **Changes on pages** a link and a heading. Set a daily check. The first run saves the text. Later runs show which sentences changed. These strategies use separate profiles that stay signed out.

<details>
<summary><b>Find results, export a table or get an alert</b></summary>

Keep Waymark running for scheduled checks. Open **Schedules** to see the results and any pages it could not read. To look up a single result, run `waymark recipes runs --run ID` with the schedule or recipe run ID. You can [send findings to a chat](docs/notifications.md). A listed destination does not confirm delivery.

```bash
waymark recipes show watch.prices
waymark schedules list
waymark recipes data --out overview.xlsx
```

</details>

**Run several agents at once.** Connect each client to the same Waymark. Give each task its own tabs and use `waymark tabs --mine` to list yours. Tasks using the same profile still share the site's session and shopping cart. [Shared control](docs/shared-control.md) explains when a second task must wait or check again.

**Check what each step was based on.** Open **Agent manager** with `waymark manager`. Choose an agent, session, tab and step. For a click or fill, inspect the target and the page snapshot the agent used, including its SHA-256 hash. [Insights](docs/provenance.md) shows failures, repeated work and estimated token counts. Select an agent in the console chart legend to filter the report, then open a recent failure to inspect its step.

**Use it from a program.** The [Python SDK and CLI](cli/README.md) come with the package. You can also use MCP or the local HTTP API.

<details>
<summary><b>Python and HTTP examples, CLI commands and MCP tool reference</b></summary>

With Waymark running, read a page from Python.

```python
from waymark_browser import WaymarkClient

with WaymarkClient(agent="report") as browser:
    print(browser.read(url="https://example.com"))
```

The default desktop address is `http://127.0.0.1:9510`. Use `GET /health` to check readiness and `GET /api/profiles?profile=default` to inspect the default profile. In [token mode](docs/access.md), the profile request needs an access token.

```bash
waymark open https://example.com
waymark snapshot
waymark read --limit 2000
waymark audit
```

## MCP tools

An address ending in `/mcp` lists the full set. The smaller [tool profiles](docs/tool-profiles.md) use `discover` to find more tools. To restrict access, use tokens.

| Tools | Job |
|---|---|
| `tabs`, `tab_groups`, `windows`, `navigate` | Open and arrange pages |
| `snapshot`, `read`, `grep`, `diff` | Find controls, [extract fields](docs/extract.md) or check changes |
| `act`, `batch`, `wait`, `evaluate` | Interact, wait for a result or run page code |
| `screenshot`, `pdf`, `upload`, `download` | Capture a page or transfer files |
| `challenge`, `request_human_help`, `await_human_help` | Inspect a challenge or ask a person for help |
| `profiles`, `network`, `auth_status`, `cookies` | Manage accounts, routes and sessions |
| `scripts`, `schedules` | [Replay steps](docs/scripts.md) or schedule a job |
| `automations` | [Add, run and schedule scripts](docs/mounting.md) of any language |
| `save_skill`, `list_skills`, `mark_skill_run` | Save and reuse a procedure in the full list |
| `whoami`, `name_session`, `history`, `audit`, `traces` | Identify a caller and review its work |
| `stats`, `report_usage` | Compare estimates with reported usage |
| `instance`, `ui_config`, `capabilities`, `plugins` | Inspect the app, adjust the console or change [plugins](docs/plugins.md) |
| `discover`, `skills` | Find tools in smaller lists or manage procedures in the extended list |

</details>

---

## How it is built

You and an agent can share a tab. Waymark checks the caller’s permissions and task, routes the action to the right browser profile and records what the action was based on.

```mermaid
flowchart TD
    A["Agent or program"] --> B["Access and task checks"]
    B --> C["Tab in a browser profile"]
    P["Person"] --> C
    C --> D["Website"]
    C -.-> E["Action ledger"]
```

[Documentation](docs/README.md) · [Architecture and modules](docs/guide/architecture.md) · [Feature reference](docs/guide/features.md) · [Console tour](docs/guide/tour.md)

## From 0.10 to 0.40.2

Versions after **0.10.0** up to **0.40.2** were developed in private and published together in **0.40.2**. The timeline below also covers later public releases.

| Versions | What got in the way | What changed and how to use it |
|---|---|---|
| 0.11–0.18 | Agents kept reading whole pages and competing for the keyboard. | Use `waymark snapshot --since last` to see changes. Give each agent its own tab so it can type while you work in another. |
| 0.19–0.28.1 | A scheduled job could use the wrong account. Several buttons could have the same label. | Assign a profile to the schedule. A missing profile stops the run. Narrow an ambiguous target before retrying. |
| 0.29–0.35.1 | An upgrade could interrupt a session. A slow job held up unrelated schedules. | Waymark checks stored data during upgrades. Give independent jobs separate profiles to run them in parallel. |
| 0.36–0.38 | Background tabs stalled, long lists stopped at the visible rows and session sign-ins disappeared on restart. | Use `waymark read --whole` on a scrolling list. Background tabs can keep loading, and a working key store lets Waymark restore session cookies. |
| 0.39–0.40.2 | Watching a price took a custom workflow. It was hard to tell how a request traveled or where a result went. | Set a price alert in **Automations**, preview the route in **Network rules** and look up the result by schedule run ID. |

<details>
<summary><b>Every version and date</b></summary>

Dates are from the version commits. See the [changelog](CHANGELOG.md) for details.

| Version | Date | Change |
|---|---|---|
| 0.10.0 | 2026-12-16 | Previous public release with concurrent agents and protected sign-in |
| 0.11.0 | 2026-12-09 | Browser engines selectable by profile |
| 0.11.1 | 2026-12-09 | Control a tab in an external browser from the desktop window |
| 0.11.2 | 2026-12-09 | Detect system language and Python in a virtual environment |
| 0.11.3 | 2026-12-09 | Match screenshots to task steps |
| 0.12.0 | 2026-12-09 | Per-profile devices and several actions in one call |
| 0.13.0 | 2026-12-09 | Read changes and replay saved steps |
| 0.14.0 | 2026-12-09 | Restore tabs on demand after a restart |
| 0.15.0 | 2026-12-10 | Distinguish one-time codes from image challenges |
| 0.16.0 | 2026-12-10 | Report whether a read found content, a sign-in page or a network error |
| 0.16.1 | 2026-12-10 | Choose typing speed and keep the start of text in rich editors |
| 0.17.0 | 2026-12-10 | Keep a profile's device settings consistent across engines |
| 0.18.0 | 2026-12-12 | Let desktop tabs accept input independently |
| 0.19.0 | 2026-12-13 | Recognize challenges from the page structure |
| 0.19.1 | 2026-12-13 | Handle a local connection failure in the Python client |
| 0.19.2 | 2026-12-13 | Check the network exit without sending cookies |
| 0.20.0 | 2026-12-13 | Fix file selection and cursor placement |
| 0.21.0 | 2026-12-14 | Explain proxy failures and which profile settings apply |
| 0.22.0 | 2026-12-15 | Start browsers on demand and park idle profiles |
| 0.23.0 | 2026-12-16 | Keep scheduled site visits across restarts |
| 0.24.0 | 2026-12-16 | Compare groups of pages on the same schedule |
| 0.25.0 | 2026-12-16 | Check risky actions against the actual target |
| 0.26.0 | 2026-12-18 | Protect drafts when a client disconnects |
| 0.27.0 | 2026-12-18 | Prefer installed Chrome for new desktop profiles |
| 0.28.0 | 2026-12-19 | Bind schedules to accounts and refine element selection |
| 0.28.1 | 2026-12-19 | Reopen profiles made before the operating system checks |
| 0.29.0 | 2026-12-19 | Upgrade a Windows instance in place |
| 0.30.0 | 2026-12-22 | Add scoped access tokens and protect stored secrets |
| 0.31.0 | 2026-12-22 | Change proxy assignments while running and check data during upgrades |
| 0.32.0 | 2026-12-23 | Report whether an action was sent, observed or verified |
| 0.33.0 | 2026-12-23 | Run automations from forms and sync profiles between computers |
| 0.34.0 | 2026-12-24 | Save and reuse successful sign-ins by default |
| 0.35.0 | 2026-12-24 | Run independent scheduled jobs side by side |
| 0.35.1 | 2026-12-24 | Restart an unresponsive external browser |
| 0.36.0 | 2026-12-25 | Separate accounts, proxies and sign-ins in the console |
| 0.37.0 | 2026-12-25 | Read lists that load as you scroll and protect tabs owned by other tasks |
| 0.38.0 | 2026-12-25 | Restore session cookies across browser engines when a key is available |
| 0.39.0 | 2026-12-26 | Add five ready-made strategies for public pages |
| 0.39.1 | 2026-12-26 | Track the product variant in a link and preview the watched section |
| 0.40.0 | 2026-12-27 | Add network rules and keep a separate current tab for each program |
| 0.40.1 | 2026-12-27 | Fix Excel exports and links to individual posts |
| 0.40.2 | 2026-12-28 | Find results by run ID, keep scrolling in the right pane and page through large replies |
| 0.40.3 | 2026-12-28 | Open sites with a service worker again after leaving them, and eleven fixes by a contributor |
| 0.41.0 | 2026-12-29 | Connect eleven more AI apps from the console, a clearer Insights page, and thirteen fixes by the same contributor |
| 0.41.1 | 2026-12-29 | Windows: a page stays open when only its picture in Waymark fails, a failed address can be tried again, and File Explorer shortcuts are left alone |
| 0.42.0 | 2026-12-29 | Add scripts directly, schedule by event, compare runs, use an in-app assistant and opt into Windows updates between jobs |
| 0.42.1 | 2026-12-30 | Security: web pages are kept away from the browser's DevTools port. Long forms are finished, tabs work in a minimised window, and faults in scripts, schedules, the assistant, updates and the console are repaired |
| 0.42.2 | 2026-12-30 | On phone profiles, taps on upload controls wait for the audit screenshot. A drag settles before the next tap. |
| 0.43.0 | 2026-12-30 | Automatic updates install the packages they need. A sign-in page is no longer taken for a check, the window in front of you stays open when memory runs short, and one line installs Waymark on a Mac |
| 0.44.0 | 2026-12-31 | Sites in the desktop window ask for camera, microphone and location, and none of them sees your address by way of an icon. What you allowed to be published is what is published. An update keeps your browsers open, and each automation has a page of its own |
| 0.45.0 | 2026-12-31 | The browser of a new account has the account's time zone, language and mouse from its start, in every process. Every way out to the internet has a name and a check. Clicks that open a window answer without a wait of three seconds |
| 0.46.0 | 2027-01-01 | Choose compatibility patches or a verified local kernel per account. Restore the original choice at any time while idle. Windows research builds are available as a source recipe only. |

</details>

## Upgrading from 0.10.0

For registered Windows instances already on a build with strict restart support,
see [automatic updates between jobs](docs/rollout-routing.md#automatic-updates-between-jobs-windows).
The first upgrade from 0.41.1 or earlier is still manual.

You can upgrade directly. **Save drafts and quit Waymark first.** Copy the entire `data/` folder, custom configuration and plugins to a safe place outside the app folder (normally `~/.waymark/app`). Keep that backup for rollback. Version 0.10.0 cannot read the new saved sign-in format.

Node.js now needs to be **22.13 or later**. Use your original Python environment. Upgrading the Python package alone leaves the old app in place.

```bash
pip install -U waymark-browser
waymark setup
```

For pipx, replace the first line with `pipx upgrade waymark-browser`. For a custom installation, run `waymark setup --dir DIR` with the original directory. Setup keeps `data/` and `config/local.json` and replaces the shipped files. Restore any other file you changed before restarting.

```bash
waymark start
waymark doctor
```

For a custom directory, start with `waymark start --app-dir DIR`.

- **Review [saved sign-ins](docs/protected-login.md) before connecting agents.** Waymark can now save logins entered directly on supported sites. By default, agents can reuse them on the same site in that profile without asking. In your own terminal, run `waymark passwords --approval ask` to require approval or `waymark passwords --enabled off` to disable saving and reuse. Turning this off keeps saved passwords and active sessions. Sign out on the site to end a session.
- **Check accounts** with `waymark profiles`. Existing Electron profiles with browsing data keep their engine. New automatic desktop profiles try Chrome, Edge and Chromium in order, then fall back to Electron. Run `waymark secrets` to check the [key store](docs/secret-store.md). Keep the original operating system account and keyring. Without a working key store, Waymark cannot save new secrets.

<details>
<summary><b>Changes for scripts, MCP clients, plugins and HTTP callers</b></summary>

- **MCP clients.** Keep `/mcp` or use `?profile=full` if you rely on the old tool names or the snapshot `refs` map. New console connections use `extended`. Follow `nextOffset` or `leftOut.rest` for [shortened replies](docs/tool-profiles.md).
- **Scripts.** Unknown top-level tool arguments now return `USAGE`. Drop `snapshot.mode` and `snapshot.depth`, which are ignored with a notice. Use the tab ID returned by the browser and fresh snapshot references. A failed open may close its new tab. Pass `keepOnError: true` to inspect it. Agents can no longer close another active task's tab.
- **[Workflow plugins](docs/plugins.md#workflow-plugins).** List each local `.mjs` module in a JSON manifest. Review its code before adding its hash to `ecosystem.trustedModules`. Repeat after each change. Clicks require the write track.
- **[Live view](docs/live-view.md).** `POST /api/copilot/:pageId/act` no longer accepts individual click, drag, type, key or wheel commands. Send complete [`human.raw` gestures](src/core/manualInput.ts) with a matching sample count.
- **Other HTTP changes.** Pass a `channel` to `POST /api/notifications/test` or it tests every configured channel. Replace `/assets/translations.cjs` with `/assets/i18n/<locale>.js` and read `globalThis.WaymarkCatalog`.

### Configuration

Check the desktop settings in `data/electron-settings.json`. Idle tasks now keep their tabs by default. Set `taskSettings.tidyOnIdle` to `true` for the previous cleanup behavior. For local test sites that need normal web input timing, use `browser.inputRules` with the site's origin and the `standard_web` tier. See [settings](src/core/settingsSchema.ts) and [verified installs](docs/release-verification.md).

</details>

---

## Measurements

| Test | What was measured | Limits |
|---|---|---|
| [AgentShield](docs/benchmark-agentshield.md) | On the dynamic form, the detector scored Waymark 0.5.0 at 0.13 and browser-use at 0.96 (0 = human, 1 = automated). The paper's human score was 0.04. | Historical results for the dynamic form only. Same model, 10 sessions per client and 6 human sessions. Median reaction time was 6.6 s for Waymark and 3.3 s for people. |
| [Page representation](benchmarks/representation/results/2026-12-27-e1345a6/report.md) | On Waymark 0.40.1 with Chrome 161, snapshots exposed all 14 action targets but only 8 of 67 required facts. Adding the planned reads recovered all 67. | Six static local pages. The full snapshot used more tokens overall than the initial HTML. The test measures what was present, without testing task success or total cost. |
| [Waymark Range](docs/profiles.md#choosing-the-device-and-when-it-changes) | The test page detected a replaced browser function on 6 of 6 visits with a substituted graphics card name and on none with the computer's own card. | A small check for one specific change. It cannot predict how a real site will treat a browser. |

## Waymark Range

[Waymark Range](https://github.com/guangxiangdebizi/waymark-range) is a companion test site and analysis toolkit. Run the same task in ordinary Chrome and in Waymark, then compare what the site recorded about the browser and its input. The graphics card check above led Waymark to use the computer's own card name by default for new profiles in 0.38.0. Run the comparison again after a change to check whether the difference is still there.

## Limits and responsible use

- Use accounts you own or have permission to operate. Collect only public data you are allowed to use. Respect site rules and rate limits. Device settings and proxies cannot guarantee anonymity. Sites can require sign-in, change layout or block automation. Check incomplete results and verify important actions on the site.
- The default control port listens on `127.0.0.1`. **Local programs have full access by default.** [Require tokens](docs/access.md) to restrict access. Your agent may send page text and screenshots to its model provider. The [local activity log](docs/local-data.md) can include automatic screenshots. Set `audit.captureScreenshots` to `false` to disable them.
- Set `safety.mode` to `review-writes` to [request confirmation](docs/shared-control.md) before actions Waymark recognizes as submissions. A page can still save or submit through an ordinary-looking button. Supervise payments, publishing and deletions.

<details>
<summary><b>Which platforms are checked?</b></summary>

[CI](.github/workflows/ci.yml) runs the app's unit tests on Linux and Windows and Chrome checks on Linux, macOS and Windows. Linux also runs Electron under a virtual display and replays the demo. macOS includes desktop startup, shutdown, downloads and agent history. On macOS the unit tests run [once a week](.github/workflows/macos-unit.yml). A few still fail there and are [listed openly](https://github.com/guangxiangdebizi/waymark-browser/issues?q=is%3Aissue+is%3Aopen+label%3A%22platform%3A+macos%22). The Windows Electron checks cover startup and external protocols.

The [release workflow](.github/workflows/release.yml) records build, lint and unit checks on Linux only. It leaves macOS, Windows and Linux desktop interactions unverified unless separate evidence is added. Check the [release evidence](https://github.com/guangxiangdebizi/waymark-browser/releases/download/v0.46.0/release-evidence.md) for [what actually ran](docs/release-verification.md). The [test plan](scripts/release-checks.json) also leaves out real phones, Windows 10, Windows and Linux on ARM, and real accounts on live sites.

With Waymark running and agents idle, run `waymark verify --offline --report-dir ./verify` to replay the handoff and check local access. Profile isolation needs two profiles. Check `not_verified` for skipped checks.

</details>

[Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
