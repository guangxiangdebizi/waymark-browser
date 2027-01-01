# Waymark 0.46.0 feature reference

Find a job, the control or tool that does it, and the conditions that can stop it.

**English** · [简体中文](features.zh-CN.md) · [Documentation](../README.md)

**New in 0.42.0:** [Add a local script](../mounting.md) · [Schedule by time, file or previous job](../scheduled-workflows.md) · [Connect the assistant](../assistant.md) · [Opt in to Windows updates](../rollout-routing.md#automatic-updates-between-jobs-windows)

- [Connect](#start-and-connect) · [Pages](#tabs-and-pages) · [Actions](#actions-and-control) · [Accounts](#accounts-and-routes)
- [Collection](#collect-and-repeat) · [Review](#review-and-maintain) · [Settings](#settings) · [Platforms and engines](#platforms-and-engines)

Each feature links to a guide. Expand a section for more options. **CLI** entries follow `waymark`. Use `waymark --help` for syntax. **MCP** entries are tool names. For a walkthrough with screenshots, see the [console tour](tour.md).

**Since** refers to the [release history](../../README.md#from-010-to-0402). For a group of features the version marks when we can confirm the group was available. A 0.10.0 entry means it was already in that public release. The later private versions arrive together in 0.40.2.

**Preview** marks features with limited test coverage. This includes local OCR, the automation package catalog and MCP tools in the [extended and admin tiers](../../src/mcp/toolProfiles.ts). [Tool profiles](../tool-profiles.md) choose which names the client sees. Access checks apply to every list. **Off** means you have to enable or configure it.

## Start and connect

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Desktop app](../quickstart/README.md) | Install the app, check prerequisites and open or quit the window. | CLI `setup` `start` `doctor` `stop` | 0.2.0 |
| [Handoff demo](../quickstart/README.md) | Fill a local ticket and test pausing without an AI account. | CLI `demo` | 0.7.5 |
| [Local verification](../security.md) | Replay the handoff and check local access and profile isolation. Skips are listed. | CLI `verify` | 0.33.0 |
| [Connected agents](../tool-profiles.md) | Connect a client, check its saved address or repair a registration. | Connected agents<br>CLI `clients` | 0.33.0 |
| [Connect more AI apps](../client-setup.md) | Find an app by name, connect it or copy an import for it, then check whether it really uses Waymark. | Connected agents | 0.41.0 |
| [MCP over HTTP and stdio](../tool-profiles.md) | Connect over HTTP or use the standard input and output bridge. List tools or call one with JSON. | `/mcp`<br>CLI `mcp` `tools` `call` | 0.2.0 |
| [Python client](../../cli/README.md) | Keep related calls in one session using `WaymarkClient`. | Python SDK | 0.10.0 |
| [JavaScript client](../../npm/README.md) | Use the SDK in a checkout with Node.js or TypeScript. | SDK source | 0.33.0 |
| [Chromium server](../quickstart/README.md#desktop-app-and-chromium-server) | Run without a desktop window. Use the web console for history and the CLI to pause. | Built checkout · `npm run server` | 0.10.0 |

<details>
<summary><b>Client setup, project instances and tool options</b></summary>

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Client instructions](../../skills/waymark-browser/SKILL.md) | Copy the browser skill to supported clients. | CLI `install-skills` | 0.33.0 |
| [Project instances](../quickstart/README.md) | Start a headless instance with a separate port and data directory. Copy the address it prints. | CLI `start` | 0.40.0 |
| [Tool lists](../tool-profiles.md) | Choose core, extended or full. Visibility and permission are separate. | MCP connection | 0.30.0 |
| [Per-connection options](../tool-profiles.md) | Request faster input or skip the extra page capture after an action on one connection. | MCP connection | 0.31.0 |
| [On-demand tools](../tool-profiles.md) | Find and call a tool omitted from the smaller lists. | MCP `discover` | 0.32.0 |
| [Paged replies](../tool-profiles.md) | Continue a short read or snapshot using the returned offset or remainder. | MCP `read` `snapshot` | 0.33.0 |
| [Large snapshots](../tool-profiles.md) | Request the rest of a snapshot even when the first viewport has no visible controls. | MCP `snapshot` | 0.40.2 |
| [Other programs](../external-programs.md) | Lease an eligible external profile to a trusted DevTools client. It can control the site. | CDP lease API | 0.33.0 |

</details>

## Tabs and pages

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Navigation](../quickstart/README.md) | Open a new tab, follow a URL or go back, forward or reload. | CLI `open` `goto` `back` `forward` `reload`<br>MCP `navigate` | 0.10.0 |
| [Tab selection](../shared-control.md) | List, activate and close tabs. On a failed open use `keepOnError` to keep the new tab. | CLI `tabs` `activate` `close`<br>MCP `tabs` | 0.10.0 |
| [Program focus](../shared-control.md) | Give programs under the same agent independent current tabs. Pass a page ID to be explicit. | CLI `whoami`<br>MCP `tabs` | 0.40.0 |
| [Snapshots](../provenance.md) | Find controls and references, including the page state a decision used. | CLI `snapshot`<br>MCP `snapshot` | 0.2.0 |
| [Changes only](../tool-profiles.md) | Compare the current snapshot with the last one. Use conditional reads for unchanged text. | CLI `diff`<br>MCP `diff` `snapshot` | 0.13.0 |
| [Text and search](../extract.md) | Read text or rendered HTML, page through it or find matching lines. | CLI `read` `grep`<br>MCP `read` `grep` | 0.10.0 |
| [Structured data](../extract.md) | Extract fields for one item or a list. Save useful selectors as a site pack. | MCP `read` | 0.33.0 |
| [Long lists](../strategies.md) | Scroll through a feed, grid or document and return to the starting position. | CLI `read --whole` | 0.37.0 |
| [Wait conditions](../quickstart/README.md) | Wait for text, a selector or a time interval. | CLI `wait`<br>MCP `wait` | 0.2.0 |
| [Pictures and PDF](../security.md) | Capture a screenshot or save a PDF where supported. | CLI `screenshot` `pdf`<br>MCP `screenshot` `pdf` | 0.10.0 |

<details>
<summary><b>Tab recovery, search and reading options</b></summary>

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Tab protection](../shared-control.md) | Restrict agents to their own tabs. This stricter mode is **off** by default. Active tasks still have protection against other tasks closing their tabs. | Settings → Tabs and memory | 0.37.0 |
| [Task groups](../shared-control.md) | Group tabs by task and inspect or change the group. | CLI `tab-groups`<br>MCP `tab_groups` | 0.10.0 |
| [Windows](../live-view.md) | Create, list or close desktop windows. | CLI `windows`<br>MCP `windows` | 0.10.0 |
| [Workspace recovery](../memory.md) | Reopen saved tabs as needed after a restart. | Desktop window | 0.14.0 |
| [Tab cleanup](../memory.md) | Inspect temporary tabs, suspend idle pages and reopen them when needed. Check for unsaved input first. | Runs → Tabs | 0.36.0 |
| [Crash recovery](../memory.md) | When a browser crashes, check its saved tabs and reopen work. Unsaved form edits can be lost. | Runs → Tabs | 0.40.0 |
| [Live handoff](../live-view.md) | See and operate an external browser tab from the Waymark window. | Live view | 0.11.1 |
| [Pattern search](../extract.md) | Use a regular expression to narrow the page text you receive. | CLI `read` | 0.40.0 |
| [Read outcomes](../auth-status.md) | Tell content apart from a sign-in page, a challenge or an error. | MCP `read` | 0.16.0 |
| [Scroll target](../input-port.md) | Keep a scroll inside the intended pane even when rendering is delayed. | CLI `scroll`<br>MCP `act` | 0.40.2 |
| [Markdown](../extract.md) | Keep headings, links and other structure when reading page text. | MCP `read` | 0.39.0 |

</details>

## Actions and control

<img src="../images/v040/en/approval.png" width="820" alt="The console asks before an agent publishes: what will be sent can be changed, allowed once or declined">

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Pointer](../input-port.md) | Click, hover or drag between elements or by distance. | CLI `click` `hover` `drag`<br>MCP `act` | 0.8.0 |
| [Keyboard and forms](../input-port.md) | Fill fields, select options, type, paste, press keys or scroll. | CLI `fill` `select` `type` `paste` `press` `scroll`<br>MCP `act` | 0.10.0 |
| [Batches](../shared-control.md) | Perform several small actions in one call. Inspect progress before repeating a failed batch. | CLI `batch`<br>MCP `batch` | 0.12.0 |
| [Outcome](../provenance.md) | Distinguish sent input, an observed change and a verified result. | MCP `act` | 0.32.0 |
| [Pause and resume](../shared-control.md) | Stop automation across the browser. Check the page before resuming. | CLI `pause` `resume` `status` | 0.2.0 |
| [Ask a person](../shared-control.md) | Request help, wait for an answer or cancel a request. | CLI `help-request`<br>MCP `request_human_help` `await_human_help` | 0.9.0 |
| [Review submissions](../shared-control.md) | **Off** by default. Choose `review-writes` and answer pending actions outside the web page. | CLI `confirm` | 0.33.0 |
| [Shared work](../shared-control.md) | Reserve a draft or basket and inspect competing tasks in one account. Named claims are unavailable with engine shards. | CLI `claims`<br>MCP `tabs` | 0.33.0 |

<details>
<summary><b>Precise input, files, scripts, safety and verification</b></summary>

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Precise clicks](../input-port.md) | Open a context menu or target a point within a control. Check the resulting menu before selecting an item. | MCP `act` | 0.30.0 |
| [Clipboard](../plugins.md) | Copy and paste within the browser using the selected clipboard provider. The default clipboard is virtual. | MCP `act` | 0.10.0 |
| [Input timing](../plugins.md) | Select typing speed, pacing, pointer and clipboard providers. | Settings → How it acts | 0.16.1 |
| [Dialogs](../shared-control.md) | Specify what to do with a prompt or check the unexpected dialog reported by an action. | MCP `act` | 0.33.0 |
| [Time limits](../tool-profiles.md) | Set a deadline for navigation, input, waiting or a batch. Check whether input was already sent before retrying. | MCP `navigate` `act` `wait` `batch` | 0.30.0 |
| [Clashing targets](../shared-control.md) | Narrow ambiguous matches and check the actual target, including controls in frames. | MCP `act` | 0.28.0 |
| [Channels](../channels.md) | Ask what targets and input methods are available. The built-in channel works on browser tabs. | MCP `discover` `act` | 0.37.0 |
| [Upload](../security.md) | Choose files from permitted folders on the computer running Waymark. | CLI `upload`<br>MCP `upload` | 0.10.0 |
| [Downloads](../downloads.md) | Save by URL or link, list saved files and retrieve files a page created. | CLI `download` `downloads`<br>MCP `download` | 0.10.0 |
| [Page scripts](../page-scripts.md) | Run JavaScript in a page. On by default since 0.9.0, subject to permissions and safety checks. | CLI `eval`<br>MCP `evaluate` | 0.7.0 |
| [Challenge handling](../plugins.md) | Inspect checks and hand them to a person. Local OCR (**preview**) can try simple images. A disappearing prompt does not prove success. | CLI `challenge`<br>MCP `challenge` | 0.2.0 |
| [Login handback](../host-login.md) | **Off** until configured. A trusted chat host can start a login request and receive control back. | Host API | 0.22.0 |
| [Safety modes](../shared-control.md) | Guard is the default. Review risky actions or use dry-run to inspect proposed input. | Settings → Asking me | 0.25.0 |
| [On-page guidance](../shared-control.md) | Mark a control with a box, arrow or label. Preview a target and the safety decision without clicking. | MCP `act` | 0.25.0 |
| [Interrupt a step](../shared-control.md) | Press Escape twice to stop the current action. Inspect the page before continuing. | Desktop window | 0.25.0 |

</details>

## Accounts and routes

<img src="../images/v040/en/accounts.png" width="820" alt="Accounts in groups, each with its status, exit and open tabs">

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Separate profiles](../profiles.md) | Keep cookies and site data apart for each account. | CLI `profiles`<br>MCP `profiles` | 0.8.0 |
| [Browser choice](../profiles.md) | Choose an engine for a profile. New desktop profiles prefer installed Chrome in automatic mode. | MCP `profiles` | 0.27.0 |
| [Device identity](../profiles.md) | Choose screen size, language and device details by profile or use host values. | MCP `profiles` | 0.12.0 |
| [Profile library](../profiles.md) | Group, duplicate, export, import, retire or restore accounts. | Accounts | 0.33.0 |
| [Site sign-in checks](../auth-status.md) | Ask the site whether a session works. Some site checks are unverified. | CLI `auth`<br>MCP `auth_status` | 0.7.0 |
| [Saved sign-ins](../protected-login.md) | Saving and reuse are on by default for supported sign-ins. Require consent or disable both. | Saved sign-ins<br>CLI `passwords` | 0.34.0 |
| [Session recovery](../protected-login.md) | Restore session cookies after a restart with a working key store. A site may still expire them. | Saved sign-ins | 0.38.0 |
| [Sync](../sync.md) | **Off** until enabled. Encrypt a profile for a folder, WebDAV or S3 and resolve conflicts. | CLI `sync` | 0.33.0 |
| [Profile proxy](../proxy.md) | Use system, direct, fixed or rule-based proxy routing. | MCP `profiles` | 0.8.0 |
| [Managed pool](../managed-pool.md) | Import subscriptions, check nodes, assign by region or rotate eligible assignments. Same-region failover is **off** by default. | MCP `network` | 0.31.0 |
| [Routes and tests](../network-rules.md) | Explain which rule matches, test a policy, check node delay and set traffic limits. | CLI `network`<br>MCP `network` | 0.40.0 |

<details>
<summary><b>Device details, visitors, imports and network diagnostics</b></summary>

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Engine migration](../profiles.md) | Use `migrate` with `dryRun` to inspect cookies before moving an Electron profile to Chrome or Edge. | MCP `profiles` | 0.31.0 |
| [Device changes](../profiles.md) | Choose graphics, screen or processor details. Changing a device can affect site data. | MCP `profiles` | 0.32.0 |
| [Profile health](../profiles.md) | Inspect recent errors, route health and reading statistics. Run device diagnostics separately. | CLI `profiles` `doctor fingerprint`<br>MCP `profiles` | 0.27.0 |
| [Phone layout](../profiles.md) | **Off** unless selected for a new anonymous profile. Test touch and a phone-sized page on the desktop. | Accounts | 0.33.0 |
| [Visitors](../profiles.md) | Create named profiles that keep no sign-ins, including visitors for public collection. | CLI `profiles --create reader --anonymous` | 0.40.0 |
| [Templates and notes](../profiles.md) | Reuse profile options from a template. Keep notes, steps and facts for the next task. | MCP `profiles` | 0.33.0 |
| [Extensions](../profiles.md) | Install a local package and assign it to compatible profiles. Agent installation is **off** by default. | MCP `profiles` | 0.33.0 |
| [Isolated runs](../profiles.md) | **Off** by default. Limit service workers and launch options in external browsers. | Profile settings | 0.33.0 |
| [Cookies](../profiles.md) | Inspect, import or export cookies with permission. Check the account before copying browser data. | CLI `cookies`<br>MCP `cookies` | 0.10.0 |
| [Local browser reuse](../profiles.md) | Automatic cookie reuse from other local browsers is **off** by default. Restrict the source browsers and domains if you enable it. | Profile settings | 0.15.0 |
| [Browser import](../profiles.md) | Select cookies, site storage, bookmarks or history to copy from a local browser. Review any skipped data. | CLI `cookies` | 0.37.0 |
| [Node DNS](../adaptive-node-dns.md) | Diagnose failures resolving proxy node names and retry within the configured resolver set. | MCP `profiles` | 0.30.0 |
| [Host exceptions](../proxy.md) | Choose which destinations bypass a profile proxy. These sites can see the computer's direct IP address. | MCP `profiles` | 0.37.0 |
| [Public nodes](../proxy.md) | Use public lists for visitors only. Accounts that keep logins cannot select those nodes. | Proxies | 0.39.0 |
| [Temporary proxy](../proxy.md) | Issue and revoke a time-limited proxy for an external download. | CLI `network` | 0.40.0 |
| [Layer comparisons](../experiments.md) | Run controlled comparisons with selected browser settings changed. | CLI `experiment` | 0.33.0 |

</details>

## Collect and repeat

<img src="../images/v040/en/automations.png" width="820" alt="Ready-made collection strategies">

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Hot lists](../strategies.md) | Find new ranking entries and highlight words of interest. | `watch.hot-lists` | 0.39.0 |
| [Accounts and posts](../strategies.md) | Follow public profiles, feeds, channels or individual posts. | `watch.accounts` | 0.39.0 |
| [Keyword watch](../strategies.md) | Collect new mentions from the sources you choose. | `watch.words` | 0.39.0 |
| [Price watch](../strategies.md) | Track price and availability for product links. | `watch.prices` | 0.39.0 |
| [Page changes](../strategies.md) | Compare sentences across visits to a page or one section. | `watch.pages` | 0.39.0 |
| [Automation forms](../recipes.md) | Inspect a recipe, install it, provide inputs and run it now or later. Publishing permission is **off** by default. | Automations<br>CLI `recipes` | 0.33.0 |
| [Recurring visits](../scheduled-workflows.md#create-a-daily-schedule) | Create, edit, enable or pause a plan. View its runs and results after restart. | CLI `schedules` | 0.23.0 |
| [Account binding](../scheduled-workflows.md#create-a-daily-schedule) | Assign a schedule to one profile. A missing account stops the job. | Schedules | 0.28.0 |
| [Export](../strategies.md) | Export collected data or run results to an Excel workbook. | CLI `recipes data --out overview.xlsx` | 0.40.1 |
| [Result lookup](../recipes.md) | Look up the recipe receipt by the schedule or recipe run ID. Check for missing pages. | CLI `recipes runs --run ID` | 0.40.2 |
| [Notifications](../notifications.md) | **Off** until a destination is added. Send results and requests for help to a phone or group chat. | Settings → Asking me | 0.33.0 |

<details>
<summary><b>Run management, scripts, skills and packages</b></summary>

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [System timers](../scheduled-workflows.md#start-from-a-system-timer) | **Off** until installed. Let Task Scheduler, launchd or a systemd user timer start a scheduled job. | CLI `schedules` | 0.33.0 |
| [Group comparisons](../scheduled-workflows.md#compare-groups-over-time) | Align visits, select a comparison group and review later results. | CLI `schedules tracks` | 0.24.0 |
| [Site pacing](../scheduled-workflows.md#site-pacing) | Check when a site can be visited again. A refusal can delay later visits. | CLI `schedules pace` | 0.33.0 |
| [Schedule tool](../scheduled-workflows.md#cli-and-automation) | Manage plans and inspect results through MCP. | MCP `schedules` | 0.31.0 |
| [One-time run](../recipes.md) | Execute a plan, workflow or job file and keep a receipt. | CLI `run` | 0.33.0 |
| [Run recovery](../recipes.md) | Inspect a partial result, resume an interrupted run, stop it or withdraw a schedule's permission. Stopping leaves finished steps in place. | CLI `recipes` | 0.33.0 |
| [Parallel schedules](../memory.md) | Run independent work together within browser, site and resource limits. | Schedules | 0.35.0 |
| [Schedule trash](../scheduled-workflows.md#cli-and-automation) | Move a plan to the trash without losing its runs. Restore it or purge it permanently. | CLI `schedules` | 0.37.0 |
| [Section preview](../strategies.md) | Check which part of a page will be watched before saving the plan. | Automations | 0.39.1 |
| [Product variants](../strategies.md) | Keep the variant in a product URL. | Automations | 0.39.1 |
| [Scripts](../scripts.md) | Turn repeated steps into a procedure, test it and run it again. | CLI `scripts`<br>MCP `scripts` | 0.13.0 |
| [Saved skills](../tool-profiles.md) | Save a procedure, look it up and record a use. | CLI `save-skill` `list-skills` `mark-skill-run`<br>MCP `save_skill` `list_skills` `mark_skill_run` | 0.10.0 |
| [Skills in extended](../tool-profiles.md) | Use one tool to save, list, retrieve and mark skills. | MCP `skills` | 0.30.0 |
| [Providers and workflows](../plugins.md) | Inspect, validate or run a workflow plugin. Review code before granting trust. | CLI `plugin`<br>MCP `plugins` | 0.15.0 |
| [Installed providers](../plugins.md) | Check provider versions and whether they declare that data leaves the computer. | MCP `capabilities` | 0.2.0 |
| [Package catalog](../plaza.md) | **Preview**. Install, update or roll back automations, providers and data-only site packs. | Automations | 0.33.0 |
| [Site packs](../plaza.md) | **Preview**. Supply named controls, sign-in checks and reading instructions for a site as data. | MCP `plugins` | 0.33.0 |

</details>

## Review and maintain

<img src="../images/v040/en/task.png" width="820" alt="One task with its steps, tabs and figures">

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Task history](../provenance.md) | Open a task, inspect its steps or stop it by ID. Without an ID, stop quits the app. | CLI `tasks` `task` `stop` | 0.9.0 |
| [Agent manager](../provenance.md) | Find sessions, then follow one tab and its steps. | CLI `manager` `agents` `sessions` `session` | 0.6.0 |
| [Ledger](../local-data.md) | Inspect an event with the snapshot it used. Review retention before deleting old entries. | CLI `audit` `trace` `prune`<br>MCP `audit` | 0.6.0 |
| [Network record](../network-record.md) | Recording is on by default. Inspect requests or export a HAR with the CLI. In the full MCP list, `audit` only reads the ledger. | CLI `requests`<br>MCP `audit` | 0.33.0 |
| [Insights](../provenance.md) | Find slow or repeated steps and compare estimates with reported usage. | CLI `stats` `insights` `usage` `dashboard`<br>MCP `stats` `report_usage` | 0.6.0 |
| [Search](tour.md) | Find pages, settings and records from the console. | Search | 0.37.0 |
| [Access tokens](../access.md) | **Off** by default. Limit program rights and restrict non-admin tokens to profiles. | CLI `tokens` | 0.30.0 |
| [Stored secrets](../secret-store.md) | Inspect key protection and change the key. Keep the original keyring for recovery. | CLI `secrets` | 0.30.0 |
| [Backup and restore](../backup.md) | Back up locally or select portable mode and rehearse a restore. Stop the app for a real restore. | CLI `backup` `restore` | 0.33.0 |
| [Memory](../memory.md) | Park idle accounts and manage tab limits. Timed idle tab suspension is **off** by default. | Settings → Tabs and memory | 0.35.0 |

<details>
<summary><b>History, console preferences, workers and upgrades</b></summary>

| Feature and guide | What you can do | Where | Since |
|---|---|---|---|
| [Agent identity](../provenance.md) | Identify the caller and name the session for later review. | CLI `whoami` `name`<br>MCP `whoami` `name_session` | 0.6.0 |
| [Browsing history](../security.md) | Find visits to open or closed tabs. The default scope is your own task. | CLI `history`<br>MCP `history` | 0.10.0 |
| [Site comparisons](../network-record.md) | Compare visits and see what the site received. Recording what scripts read from the browser is **off** by default and restricted to visitors. | CLI `requests` | 0.33.0 |
| [Training export](../provenance.md) | Inspect or export redacted examples from recorded sessions. Check the contents before sharing. | CLI `traces`<br>MCP `traces` | 0.15.0 |
| [Console layout](../localization.md) | Choose language, appearance and controls. Inspect or change UI preferences. | CLI `ui`<br>MCP `ui_config` | 0.18.0 |
| [Batch management](../several-at-once.md) | Select several accounts, sign-ins, tasks, tabs or schedules and review each result. | Console lists | 0.37.0 |
| [Display clock](tour.md) | Choose the time zone for Waymark and its messages, and another for the times you see in this browser. | Settings → General | 0.40.0 |
| [Local services](../access.md) | Electron protects Waymark ports. Extra blocking of other loopback ports for pages from elsewhere is **off** by default. | Network settings | 0.30.0 |
| [Storage health](../local-data.md) | Inspect stores, usage and past upgrades. | MCP `instance` | 0.31.0 |
| [Disk cache](../local-data.md) | Set a disk cache limit for each profile. Clearing caches on park is **off** by default. | Browser settings | 0.33.0 |
| [Browser workers](architecture.md#splitting-work-between-processes) | **Off** by default. Split profiles across workers with engine shards. | Engine settings | 0.16.0 |
| [Rolling updates](../rollout-routing.md) | Inspect instance routing and session bindings without claiming a route. | CLI `rollout` | 0.22.0 |
| [Verified downloads](../release-verification.md) | Check downloaded release files before replacing an installation. | CLI `setup` | 0.30.0 |
| [Restart service](../service.md) | **Off** until installed. Bring Waymark back after the computer restarts. | CLI `service` | 0.35.0 |
| [Instance registration](../service.md) | Forget a stopped instance and leave its files in place. | CLI `forget` | 0.40.0 |

</details>

<details>
<summary><b>Command families with subcommands</b></summary>

| After `waymark` | Available subcommands |
|---|---|
| `doctor` | `fingerprint` |
| `clients` | `repair` |
| `network` | `status`, `assign`, `nodes`, `rules` (get, set, test, explain), `settings`, `proxy`, `revoke`, `test` |
| `recipes` | `list`, `show`, `install`, `run`, `schedule`, `runs`, `data`, `resume`, `stop`, `allow`, `ungrant`, `save-script` |
| `schedules` | `list`, `pace`, `tracks`, `pool`, `track`, `results`, `replay`, `install`, `installed`, `uninstall`, `create`, `edit`, `run`, `stop`, `enable`, `disable`, `runs`, `review`, `remove`, `restore`, `purge` |
| `service` | `install`, `status`, `start`, `remove` |

For the complete argument lists see the [CLI parser](../../cli/src/waymark_browser/cli_parsers.py), [command modules](../../cli/src/waymark_browser/commands/) and [tool schemas](../../src/mcp/tools/).

</details>

## Settings

Start with **Asking me** and **Saved sign-ins** before connecting an agent to a real account. In the default local mode programs on this computer have full control. Review site rules and permissions before scheduling any work.

<details>
<summary><b>Console settings and the configuration behind them</b></summary>

| Section | What you can change | Reference |
|---|---|---|
| General | Language, time zone, theme, layout, density, width, toolbar, modules and UI usage preferences | [Localization](../localization.md) |
| Asking me | Help requests, review mode, events and notification destinations | [Shared control](../shared-control.md) |
| Tabs and memory | Cleanup, idle time, concurrent runs, retries, thumbnails, focus and whose tabs an agent can use | [Memory](../memory.md) |
| How it acts | Input protection, pointer activity, protected sites, keyboard, clipboard, timing and OCR providers | [Plugins](../plugins.md) |
| Saved sign-ins | Saving, reuse, approval and session recovery | [Sign-ins](../protected-login.md) |
| Storage and sync | History, results, raw data retention, disk use and sync | [Local data](../local-data.md) |
| Help | Guide, diagnostics, configuration file and shortcuts | [Tour](tour.md) |

The [console registry](../../src/app/shell/console-settings-registry.js) lists the individual controls. The [settings schema](../../src/core/settingsSchema.ts) also covers file-only options. Check `RUNTIME_SETTINGS` before placing a key in the desktop settings file.

| Configuration groups | What they control |
|---|---|
| `environment`, `server`, `settingsFile`, `taskDirectory`, `access` | Instance defaults, listener, paths and token policy |
| `browser`, `engine`, `profiles`, `network`, `proxy` | Launch, input rules, devices, memory, workers, routes and pools |
| `tasks`, `taskSettings`, `safety`, `auth`, `challenge` | Ownership, cleanup, safety decisions, sign-in checks and challenge limits |
| `downloads`, `uploads`, `extensions` | File locations, size limits, optional scanning and extension permissions |
| `capabilities`, `ecosystem`, `schedules`, `collecting`, `notifications` | Providers, trusted code, parallel work, retention and delivery |
| `audit`, `netlog`, `insights` | Captures, network history and usage estimates |
| `home`, `uiLanguage`, `uiTimezone` | Quick links, interface language and clock |

</details>

## Platforms and engines

The cells describe checks configured in [CI](../../.github/workflows/ci.yml). **No job** means there is no dedicated end-to-end run with that engine in the workflow. It says nothing about whether the engine is installed on your computer.

| Engine | Linux | macOS | Windows |
|---|---|---|---|
| Chrome | Tools, profiles, actions and recovery | Same Chrome checks | Same Chrome checks |
| Electron window | Virtual display, handoff demo, access, downloads, agent history | Start and stop, downloads, agent history and languages | Startup and external protocols |
| Edge | No job | No job | No job |
| Standalone Chromium | No job | No job | No job |
| Firefox | No job | No job | No job |
| Camoufox | No job | No job | No job |

New desktop profiles in automatic mode try Chrome, Edge and Chromium, then Electron. The server defaults to Chromium. [Firefox and Camoufox](../../src/browser/engine/NonChromiumEngines.ts) use Playwright's Firefox launcher. It drives Camoufox and the Firefox build that Playwright ships (`npx playwright-core install firefox`), not an ordinary Firefox. If Camoufox is missing, Waymark can try Firefox. Chromium-specific controls such as DevTools leases do not apply to every engine. Check [engine providers](../../src/browser/engine/providers/) and [profile restrictions](../profiles.md).

The [release workflow](../../.github/workflows/release.yml) records Linux build, lint and unit checks. Use [release evidence](../release-verification.md) to see which checks ran for a given commit. Mobile layouts are exercised in desktop emulation. The [test plan](../../scripts/release-checks.json) leaves out real phones, Windows 10, Windows and Linux on ARM, and real accounts on live sites.

Next → [Console tour](tour.md) · [How Waymark works](architecture.md)
