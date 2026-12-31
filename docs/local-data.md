# What Waymark Browser stores on your machine

[简体中文](local-data.zh-CN.md)

This guide covers local files, retention and deletion for an installation made with `waymark setup` and started with `waymark start`. Using `waymark setup --dir DIR` puts the app and its `data` folder in `DIR`. If you enable [sync](sync.md) or [notifications](notifications.md), check what goes to each destination.

| Placeholder | Default |
|---|---|
| `~/.waymark` | `%USERPROFILE%\.waymark` on Windows, `~/.waymark` on macOS and Linux. `WAYMARK_HOME` moves it. |
| `APP` | `~/.waymark/app` (the app's source and build; `waymark setup --dir` changes it) |

The desktop app reads its settings from `APP/config/electron.json`. Every `data/...` path below is relative to `APP`.

## Files

| What | Where | What is in it | How long it stays |
|---|---|---|---|
| Action ledger | `data/electron-audit/events.jsonl` | One JSON line per step: time; who drove it (agent, how it was identified, session, window, MCP clientInfo name and version); tab; action; element ref; page address and title before and after (query parameters that look like credentials, such as `token`, `password`, `session`, `code`, are replaced with `***`); status, error and duration; which pointer, keyboard and pacing providers ran; the id and SHA-256 of the snapshot the step was based on. Values an agent typed or filled are stored as their length only. One `mcp.call` line per tool call records the tool, a summary of its arguments without values, request and response sizes and duration. Pause and resume, settings changes and the token usage agents report are ledger lines too. | Until you delete it, or for as long as **Settings → Storage and sync → Record of steps** says (`audit.retentionDays`, default 0 = keep). Older lines go at a start and once a day. |
| Snapshots | `data/electron-audit/snapshots/<id>.json` | The page address and title and one line per visible interactive element: its role, its name (label text), and its state. Text fields are stored as `empty` or `filled`, never with their value; selects keep the selected option and the option labels; checkboxes keep checked or unchecked. The file's `hash` is the SHA-256 of its `text`, and ledger steps point to it by id and hash. | Removed together with the ledger lines that reference it (`waymark prune`, `audit.retentionDays`). |
| Screenshots | `data/electron-audit/screens/<event id>.jpg` or `.png` | Screenshots an agent asked for (`screenshot` tool, `waymark screenshot`). The desktop app does not take a screenshot after each step (`audit.captureScreenshots` is `false` in `APP/config/electron.json`). | Deleted after `audit.screenshotRetentionDays` (14 days by default), at a start and once a day; `waymark prune` deletes them too. All together they take at most `audit.maxScreenshotBytes` (2 GB; `0` for no limit), the oldest go first. The ledger records each removal as `audit.retention`, with the setting that caused it. |
| Network record | `data/electron-audit/netlog/` | What sites received from the browser and answered: every request, what pages sent, and refused answers. Passwords, cookies, credentials and one-time links are masked before they are written ([network-record.md](network-record.md)). | 14 days or 512 MB (`netlog.retentionDays`, `netlog.maxMb`). `netlog.enabled: false` turns it off. |
| Browser profile | `data/electron-profile/` | Chromium's profile for the Waymark window: cookies, local storage, IndexedDB, cache, permissions, history of the tabs you and agents opened. This is where your sign-ins live. | Until you delete it. |
| Profiles | `data/electron-profile/profiles/<name>/` (or the profile's `userDataDir`) | The same as the browser profile above, for each profile declared under `profiles` in the settings file ([profiles](profiles.md)), with its own `waymark-session-cookies.enc`. Created the first time a tab of the profile opens. | Until you delete it; removing a profile from the settings does not delete its folder. |
| Session cookies | `data/electron-profile/waymark-session-cookies.enc` | A copy of the browser's session cookies (cookies without an expiry date, which Chromium would drop on exit), names and values included, sealed ([secret store](secret-store.md)), so sign-ins survive a restart. Written when cookies change and on quit. | Restored at startup only if the copy is at most 30 days old. Turn the copies off, for every browser, under Settings → Saved sign-ins or with `"persistSessionCookies": false` under `browser` in the settings file; what was kept is deleted at once. |
| Sign-ins that a browser of its own does not keep | `waymark-engine-cookies.enc` in the profile's folder | The same copy of the session cookies for a profile in Chrome, Edge, Chromium, Firefox or Camoufox, one part for each browser the profile uses. Where Windows cannot encrypt the cookies of Chrome, Edge and Chromium and you chose `WAYMARK_KEY_BACKEND=file`, all their cookies, from then on ([secret-store.md](secret-store.md)). Never for an anonymous profile. Written within 10 seconds of a change and before Waymark closes the browser. | Until the profile is removed, becomes another device or signs out everywhere. Handed back at the next start; expired cookies and a copy older than 30 days are not. |
| What is remembered about a profile | `waymark-memory.json` in the profile's folder | Notes, steps, facts and an address that agents or you wrote down ([profiles](profiles.md#what-is-remembered-about-a-profile)). Plain text; secrets are refused. | Until it is forgotten in the console or by an agent, or the profile's folder is deleted. |
| What sites may use of this computer | `waymark-site-permissions.json` in the profile's folder | Your answers when a site in a tab of the window asked for the camera, the microphone, your location and the like: the site, the thing, yes or no, and when ([profiles](profiles.md#what-sites-may-use-of-this-computer)). Plain text. | Until you take an answer back in the console, or the profile's folder is deleted. |
| Settings | `data/electron-settings.json` (the desktop app also reads `data/settings.json` first, if present; same-name profiles use the desktop entry, and changes are written only to `data/electron-settings.json`) | What you changed in the console, such as the UI language or the provider of a capability slot, and anything you add (download limits, sign-in recipes, quick links, profiles, proxy rules). A change in the console writes that setting alone, so what you edit here while Waymark runs stays. A file that does not read is left as it is, and the change is refused. Proxy passwords and subscriptions you write here are sealed at the next start; the file keeps a reference. Waymark never copies them into the ledger, logs or its answers. | Until you change or delete it. |
| Profile store | `data/profiles.sqlite` | When each profile was made, its group, external id and template; the seed of how it types and points; templates; the trash with each trashed profile's settings (passwords sealed as in the settings) and what its folder was; folders still to be removed ([profiles](profiles.md#where-this-is-kept)). | Until you delete it. Trashed profiles stay until restored or purged. |
| Extensions | `data/extensions/<id>/` | Installed by `waymark profiles --install-extension` ([profiles](profiles.md#extensions)); each folder holds the unpacked extension and `.waymark.json` (where it came from, when). | Until you remove it. |
| Backups | `data/backups/` and where you write them | Made only when you ask: `waymark backup` ([backup](backup.md)). Sign-ins included, caches and keys never. | Until you delete them. |
| Profiles kept in sync | `data/sync/`, `waymark-sync.json` in the profile's folder, and `waymark-sync/` in the folder, share or bucket you chose | Only for profiles you turned it on for ([sync](sync.md)): this computer's id, the storages without their passwords, and which version this computer has. Cookies on their way into the browser are in `waymark-sync-cookies.enc`, sealed. What is in the storage is encrypted with your passphrase, which is in `data/secrets/sync.enc`, sealed. | Here until you turn it off. In the storage until you delete it: the last ten versions and one a day for thirty days. |
| Sealed secrets | `data/secrets/`, `data/network/nodes.enc` | Proxy passwords and subscriptions from the settings, the list of keys and sealed files, and the pool's nodes ([secret store](secret-store.md)). The key itself is in the operating system's key store. | Until you delete it. `waymark secrets --rotate` changes the key. |
| Nodes that anybody can read | `data/network/public-nodes.json` | The nodes of [public lists](proxy.md#lists-that-anybody-can-read) as they were read last, for a start without the list. | Written anew at every refresh. |
| Time zones | `data/zones/<zone>/windowsZones.res` | Windows: a table that tells a browser of an account which time zone it has ([profiles](profiles.md#identity-persona-or-host)). Nothing of a site or an account. | Made again when it is missing. |
| What is read from sites by name | `data/site-packs/own.<host>/` | The selectors agents saved with `read {as}` ([extract](extract.md#saved-by-name)), never a value; the versions before are beside it. | Until you delete the folder. |
| Schedules | `data/tasks/schedules-<instance>.sqlite` and `schedules-<instance>-files/<schedule>/<run>/` beside it | The plans, a record of every run with what it returned, and the visits per site. Of a page only its title and about 280 characters of its text. The folder holds what workflow modules wrote for a run and results above 256 KB ([scheduled workflows](scheduled-workflows.md)); `schedules.resultRetentionDays` removes those of older runs, except the newest of each schedule. An upgrade leaves the folder as it is and does not copy it first; a backup has both. | Until you delete the schedule for good: moved to the trash, it keeps everything. `schedules.runDays` (default 0 = keep) removes the records of older runs with their files once a day. Of each schedule the last 50, the last one that succeeded and those you reviewed stay. The file gives the space back at the next start. |
| What strategies read | `data/collected/collected.sqlite`, `data/collected/raw/<site>/<day>.jsonl.gz` | What the [ready-made strategies](strategies.md) read of public pages: who and what was looked at, every reading of its numbers, which exits and countries a site let in. `raw/` has the answers of the sites as they came. No sign-in is used, so none is in it. | The readings until you delete them. The answers too, unless `collecting.keepRawDays` says after how many days they go. |
| Downloads | `data/downloads/<id>/` | Files agents downloaded with the `download` tool and files that pages saved (`file/<name>`), a `download.json` record (address, size, SHA-256, scan result), and `quarantine/` for files a configured scanner flagged. Waymark never opens downloaded files. | Until you delete them (`waymark downloads delete ID`). `downloads.directory` in the settings file moves the folder. |
| App log | `~/.waymark/logs/app.log` | Console output of the app started by `waymark start`: startup messages, warnings and errors. | At 10 MB it moves to `app.log.1`, older ones to `.2` and `.3`, at a start and while the app runs. Lines written in the instant of the move can be lost. |
| Runs | `~/.waymark/runs/<job>/` and `~/.waymark/logs/run.log` | One receipt for each `waymark run`: job, times, outcome, counts, the ID of its record in the schedules, processes left over, and the `--then` command. `last-check.json` holds the latest time there was nothing to do. The log is the console output of the Waymark that was started. | The latest 50 receipts of each job; the log starts anew above 5 MB. |
| System entries | `~/.waymark/os-schedules.json` | The entries `waymark schedules install` made in Task Scheduler, launchd or systemd: schedule ID and name, minute, command. | Until `waymark schedules uninstall`. |
| Access tokens | `data/tasks/access-<instance>.sqlite` | Made with the first `waymark tokens create`: name, scopes, profiles, times and the SHA-256 of each token, never the token ([access](access.md)). | Until you delete it, which ends every token. |
| Master token | `~/.waymark/access/<port>.token` | Made when tokens are first required: the token the command line and the window use, readable by your user only. | Until you delete it; Waymark then makes another at its next start. |
| Start after a restart | `~/.waymark/service.json`, `waymark-alive.json` in the browser profile folder | Only after `waymark service install`: which instances start when you sign in, when they were started, and how that went. The second file is there always: the time this instance last ran, written every minute ([after a restart](service.md)). | The first until `waymark service remove`; the second is overwritten. |
| Process file | `~/.waymark/app.json` | Process id, app folder and address of the app `waymark start` launched, so `waymark stop` can find it. | Removed by `waymark stop`. |
| Upgraded instances | `~/.waymark/instances/<port>/` | Created by `scripts/upgrade_windows.py`. `data/` holds what the `data/...` rows above describe, for an instance whose data was in a release folder; `backups/` holds one copy without caches per upgrade, sign-ins included; `config.json`, `launch.cmd` and `startup.log` start it; `rehearsal.log` is what a release that did not start here wrote in its trial; `switching.lock` is empty and held while an update has it closed. | Until you delete it. |
| Browsers left open during an update | `waymark-handover.json` in the browser profile folder, `waymark-browser-handover.json` in the folder of each browser | Exists for seconds, between two releases: which tabs, tasks and MCP sessions go on, the order of the tabs in the app's window, and a one-time token for the browser. Readable by you only, deleted when it is read, in no backup. It holds no cookie and no address of a proxy |
| Notes for upgrades | `data/electron-profile/waymark-state.json`, `data/state-backups/` | Which release used the data last and the form of each file; copies made before upgrades ([Upgrades](#upgrades)). | The five latest copies. |
| Conversations with the assistant | `data/assistant/` | What you and the assistant wrote, and one file for each tool call with what went in and came out, secrets taken out. | Until you delete one; it can be restored for 30 days. `assistant.keepDays` (default 0 = keep) removes those without a new message for so many days, except one that waits for your answer. |
| Tidying up | `~/.waymark/tidy.json` | Windows: how many old versions and backups of updates stay after an update, once you turned that on, and when that last ran ([what updates leave behind](rollout-routing.md#what-updates-leave-behind)). | Until you delete it, which turns it off. |
| Names of instances | `~/.waymark/instance-names.json` | The names you gave the Waymark instances of this computer, by port ([several instances](service.md#several-instances-on-one-computer)). | Until you take the names away. |
| The window | `~/.waymark/window.json`, `waymark-window.json` in the browser profile folder | Windows: where the window that the Waymarks of this computer share was last ([one window](service.md#several-instances-on-one-computer)). The second file exists for the seconds of an update that finds the window on the desktop. | The first is overwritten; the second is deleted when it is read. |
| Install record | `~/.waymark/install.json` | The app folder the latest `waymark setup` installed to (from 0.7.6), so `start` and `doctor` find a folder chosen with `setup --dir` without `--app-dir`. | Overwritten by the next `waymark setup`. |
| Install record | `APP/.waymark-source.json` | Where `waymark setup` took the source from: the GitHub release or ref, or the local archive, its SHA-256 and whether it was verified. | Replaced by the next `waymark setup`. |

The **agent manager** (Ctrl+Shift+M; Shift+Command+M on macOS) and the **insights** dashboard (Ctrl+Shift+D) store nothing of their own: they read the ledger each time they open. Insights metrics, session summaries and recommendations are derived from that ledger, not kept in a separate report database. A file you explicitly export or save remains where you saved it until you delete it.

**Local CAPTCHA reading.** When the ddddocr provider reads a challenge, the image goes to a Python process on this machine (`python/ocr_worker.py`) through a pipe. Waymark writes no challenge image to disk; the ledger records that a challenge was found and how it was handled, not the answer.

**The clipboard.** The default clipboard provider is a per-session clipboard inside Waymark. It never reads or writes your system clipboard unless you switch the clipboard slot to the system provider.

## Upgrades

Everything above belongs to an entry in `src/core/state/registry.ts`: where it is, the number of its form, and whether people would miss it. `waymark-state.json` in the browser profile folder notes which release used the data last and in which forms.

At the first start of another release, before anything is read:

1. Data in a newer form than this release knows stops the start. Nothing is written to it.
2. What people would miss is copied to `data/state-backups/<time>-<old version>/`: settings, keys, accounts and personas, cookies, proxies and exits, schedules, tokens, skills, scripts, what is remembered about each profile, stored passwords, open tabs. The five latest copies are kept. History (ledger, screenshots, tasks, downloads) and browser storage other than cookies are not in it; `scripts/upgrade_windows.py` copies those as well.
3. Files in an older form are brought to the new one, and files a release adds are made from what is there (0.33: `profiles.sqlite` from the profiles of both settings files). Each copied file is compared with what it copies before anything changes. Then everything is counted again. If a step fails or something is missing, the copy goes back and the start stops with the reason.

`scripts/upgrade_windows.py` counts on the stopped instance, compares that with what the new release found, for cookies per account, and returns to the old release on any loss. It compares numbers, not contents, and a number that could not be read is not compared. A browser that stays open during the update ([how](rollout-routing.md#browsers-that-stay-open)) writes its cookies itself meanwhile: they are neither counted nor copied.

`GET /api/state`, the MCP tool `instance` (action `stored`) and **Settings → Storage and sync** show what is stored, how much, and past upgrades. Counting takes a while with a lot of data, so the answer is the last count, true at `countedAt`, and nobody waits; while `counting` is true a newer one is on its way, and asking again gives it. `GET /api/storage`, the space used, answers the same way and has no numbers yet right after a start. The copies hold sign-ins: protect them like the profile folder. An agent cannot upload files from them.

A new kind of file needs an entry in the registry; `tests/state_upgrade.test.ts` fails for a file name in the source without one. When an older release would misread a new form, raise `format` and add the step to `steps`.

## A folder that is "already in use"

Each data folder holds `waymark-userdata.lock` while a Waymark works with it. After a crash or a forced end the file stays, and the next start removes it when its process is gone, or when the program that now has the process number started after the lock was written. If the start is refused, the error names the program that holds the folder and since when it runs: end it with `waymark stop` or by closing its window, or, where Waymark started by itself, with **Quit Waymark** in the window's menu.

One desktop Waymark runs per data folder. Opening it a second time brings its window forward, also a minimised one, and the second start ends with code 0. Instances with different data folders run side by side. If the first one is still closing, the second waits until the data is free and then starts, for up to 60 seconds (`WAYMARK_START_WAIT_SECONDS`). A Waymark that started by itself has no window until you ask for it, and closing that window does not end it ([running without a window](service.md#running-without-a-window)).

`waymark stop` asks the app to close and waits up to 20 seconds before it ends it by force.

## When the desktop does not start

A file that is missing, a port another program has, or a data folder in use: a start from an icon shows a message in the language of the system, with the technical line below it, and ends. A start whose output somebody reads (`waymark start`, `waymark run`, an upgrade, a scheduled task) shows no message box: the line `Waymark cannot start: ...` is in its log and the exit code is 1. In both cases no process stays behind.

## Deleting

Stop the app first (`waymark stop`, or **Quit Waymark**, or close its window if you started it yourself), then:

| To delete | Do |
|---|---|
| Ledger lines, snapshots and screenshots older than N days | `waymark prune --days N` shows what would go; `waymark prune --days N --yes` deletes it. The ledger is rewritten through a temporary file. |
| Everything of the history older than N days: steps, screenshots, tasks, runs of schedules, conversations with the assistant | **Settings → Storage and sync → Clean up now**, which lists what goes and how much it is and lets you choose, or `waymark tidy --days N`, then with `--yes`. |
| Old versions and the backups that updates made | The same page, or `waymark tidy`, then `waymark tidy --yes`. |
| The whole trace | Delete `data/electron-audit/`. Waymark creates an empty one at the next start. |
| Sign-ins and browsing data | Delete `data/electron-profile/` (this includes `waymark-session-cookies.enc`). |
| Only the session-cookie copy | Delete `data/electron-profile/waymark-session-cookies.enc`. |
| One profile's sign-ins and data | Delete `data/electron-profile/profiles/<name>/` (or its `userDataDir`) while Waymark is stopped. |
| Downloads | **Runs → Downloads** in the console, `waymark downloads delete ID`, or delete `data/downloads/`. |
| Settings | Delete `data/electron-settings.json`; defaults return at the next start. Delete `data/secrets/settings.enc` too for the passwords in it. |
| Everything Waymark stored | Delete `~/.waymark` and `APP` (inside `~/.waymark` unless you chose another folder with `setup --dir`), then `pip uninstall waymark-browser` (or `pipx uninstall waymark-browser`). |

**Starting a demo from a clean ledger.** The ledger lives in the app folder, `APP/data/electron-audit/` (on Windows `<app folder>\data\electron-audit\`), not in `WAYMARK_HOME`: a fresh `WAYMARK_HOME` leaves it as it is, and so do old steps such as closed tabs in the Activity panel and the Agent manager. To show only the next run, `waymark stop`, move or delete that folder, then `waymark start`; Waymark creates an empty ledger. Keep `data/electron-settings.json` if you want to keep the interface language.

```powershell
waymark stop
Move-Item "$env:USERPROFILE\.waymark\app\data\electron-audit" "$env:USERPROFILE\waymark-ledger-backup"
waymark start
```

**Stop Waymark before updating.** Back up data, custom settings and plugins outside the installation. `waymark setup` keeps only `data/`, `node_modules/` and `.venv/`. It replaces other files in `APP`, including `config/local.json` and `config/electron.json`. Repeat `--dir DIR` if you chose a custom directory. Restore your local overrides, including any change to `audit.retentionDays`, before starting.

## Where page content goes: the model provider boundary

Waymark Browser calls a language model in one case only: when you have connected one to the [assistant](assistant.md#data-and-costs) in the console. The provider you chose then receives your messages, the selection you attach and the results of the assistant's tools, which can include text of pages. Its key is sealed on this computer. Without such a connection Waymark has no model API key and sends nothing to a model provider.

Your agent calls one of its own. Claude Code, Codex or any other MCP client calls Waymark's tools and receives the results: page text from `read`, element names and field values from `snapshot`, screenshots, download contents, the results of `act`. The agent then sends what it received to the model service it is configured to use, under that service's terms. Whatever a tool returns to your agent can reach that model service.

Ways to keep that boundary narrow:

- Use **Pause all AI** before entering sensitive data. Check the page and [saved sign-ins](protected-login.md) before resuming. By default agents can reuse saved sign-ins. You can require approval each time.
- Password, payment-card and one-time-code fields are shown to agents as `filled (value hidden)`.
- Close unrelated tabs and use [access tokens](access.md) to restrict the profiles and operations available to each client.
- Choose the model service, its data settings and retention for your agent the same way you would for any other content you paste into it.

The demo (`waymark demo`) uses a page on `127.0.0.1` with fake data. Its scripted agent is a local script that calls no model. When you have your own agent fill the demo ticket, that fake data goes to your agent's model service like any other page.

## The question for a newer version

When somebody opens the console and the last answer is a day old, Waymark asks `https://api.github.com/repos/guangxiangdebizi/waymark-browser/releases/latest` for the newest published version, through the system's proxy. The request names no version, no computer and no account; GitHub sees the network address it comes from, as with any page. The answer is kept in memory. Nothing is downloaded: Home shows one line with a link, and **Settings → Help** says what was found.

- Turn it off there (**Tell me about new versions**), with `"updates": { "check": false }` in the settings file, or with `waymark update disable`. Then nothing is asked unless you press **Check now**.
- `"updates": { "feed": "https://…" }` asks another address, which has to answer like GitHub: `tag_name` and `html_url`.
- A source checkout asks nothing until it is turned on. A Waymark whose console nobody opens asks nothing either.

Nothing here installs anything. What does is described in [automatic updates](rollout-routing.md#automatic-updates-between-jobs-windows), which have their own switch and their own proof of where a release comes from.

## Browser caches

Each cache of a profile (web pages, compiled scripts) may take `browser.hygiene.diskCacheBytes`, 100 MB by default, in the desktop app and in Chrome, Edge, Chromium, Firefox and Camoufox. `0` leaves it to the browser, which then goes by the free space of the disk. The limit applies from the next start of the browser.

- While a browser runs, its cache can be larger by the changes it has not merged yet (up to about 200 MB with Chrome 145); it merges them when it closes.
- Some browsers do not hold every cache to the limit, and one that grew before there was a limit stays large. When a browser closes, Waymark therefore empties any cache of more than twice the limit. The desktop app looks at its compiled scripts once an hour.
- `browser.hygiene.trimCacheOnPark: true` empties the caches whenever a profile is parked. Its next use loads everything from the network again, so it is off by default.

Cookies, sign-ins, site data and what sites keep for use without a network are never part of this. The list of what counts as a cache is `src/core/state/profileCaches.json`; the copy an upgrade makes uses the same one.

## Limits

- `events.jsonl` grows without a size limit unless you prune it or set `audit.retentionDays`. So does `startup.log` of an instance started by the scripts for managed Windows installations.
- What you write into `APP/config/electron.json`, `waymark setup` overwrites on update. The console writes `audit.retentionDays` into the settings file, which stays.
- Sealed files can be opened by programs that run as you ([secret store](secret-store.md#limits)).
- What a person types or clicks in a page is not written to the ledger; pause and resume, settings changes and challenge hand-offs are.
