# What Waymark Browser stores on your machine

[中文](local-data.zh-CN.md)

Waymark Browser keeps everything it records in files on your own machine. This page lists each file, what is in it, how long it stays and how to delete it. Paths are for an install made with `waymark setup` and started with `waymark start`; `waymark setup --dir DIR` puts the app (and its `data` folder) in `DIR` instead.

| Placeholder | Default |
|---|---|
| `~/.waymark` | `%USERPROFILE%\.waymark` on Windows, `~/.waymark` on macOS and Linux. `WAYMARK_HOME` moves it. |
| `APP` | `~/.waymark/app` (the app's source and build; `waymark setup --dir` changes it) |

The desktop app reads its settings from `APP/config/electron.json`. Every `data/...` path below is relative to `APP`.

## Files

| What | Where | What is in it | How long it stays |
|---|---|---|---|
| Action ledger | `data/electron-audit/events.jsonl` | One JSON line per step: time; who drove it (agent, how it was identified, session, window, MCP clientInfo name and version); tab; action; element ref; page address and title before and after (query parameters that look like credentials, such as `token`, `password`, `session`, `code`, are replaced with `***`); status, error and duration; which pointer, keyboard and pacing providers ran; the id and SHA-256 of the snapshot the step was based on. Values an agent typed or filled are stored as their length only. One `mcp.call` line per tool call records the tool, a summary of its arguments without values, request and response sizes and duration. Pause and resume, settings changes and the token usage agents report are ledger lines too. | Until you delete it. `audit.retentionDays` in `APP/config/electron.json` (default 0 = keep) removes older lines at startup. |
| Snapshots | `data/electron-audit/snapshots/<id>.json` | The page address and title and one line per visible interactive element: its role, its name (label text), and its state. Text fields are stored as `empty` or `filled`, never with their value; selects keep the selected option and the option labels; checkboxes keep checked or unchecked. The file's `hash` is the SHA-256 of its `text`, and ledger steps point to it by id and hash. | Removed together with the ledger lines that reference it (`waymark prune`, `audit.retentionDays`). |
| Screenshots | `data/electron-audit/screens/<event id>.jpg` or `.png` | Screenshots an agent asked for (`screenshot` tool, `waymark screenshot`). The desktop app does not take a screenshot after each step (`audit.captureScreenshots` is `false` in `APP/config/electron.json`). | Deleted at startup after `audit.screenshotRetentionDays` (default 14 days), and by `waymark prune`. |
| Browser profile | `data/electron-profile/` | Chromium's profile for the Waymark window: cookies, local storage, IndexedDB, cache, permissions, history of the tabs you and agents opened. This is where your sign-ins live. | Until you delete it. |
| Profiles | `data/electron-profile/profiles/<name>/` (or the profile's `userDataDir`) | The same as the browser profile above, for each profile declared under `profiles` in the settings file ([profiles](profiles.md)), with its own `waymark-session-cookies.json`. Created the first time a tab of the profile opens. | Until you delete it; removing a profile from the settings does not delete its folder. |
| Session cookies | `data/electron-profile/waymark-session-cookies.json` | A copy of the browser's session cookies (cookies without an expiry date, which Chromium would drop on exit), names and values included, so sign-ins survive a restart. Written when cookies change and on quit. | Restored at startup only if the copy is at most 30 days old. Turn the copy off with `"persistSessionCookies": false` under `browser` in `APP/config/electron.json`. |
| Settings | `data/electron-settings.json` (the desktop app also reads `data/settings.json` first, if present; same-name profiles use the desktop entry, and changes are written only to `data/electron-settings.json`) | UI language, the active provider per capability slot, the ambient-mouse switch, and anything you add (download limits, sign-in recipes, quick links, profiles, proxy rules). Proxy passwords you write here are stored in plain text; Waymark never copies them into the ledger, logs or its answers. | Until you change or delete it. |
| Downloads | `data/downloads/<id>/` | Files agents downloaded with the `download` tool (`file/<name>`), a `download.json` record (address, size, SHA-256, scan result), and `quarantine/` for files a configured scanner flagged. Waymark never opens downloaded files. | Until you delete them (`waymark downloads delete ID`). `downloads.directory` in the settings file moves the folder. |
| App log | `~/.waymark/logs/app.log` | Console output of the app started by `waymark start`: startup messages, warnings and errors. | Appended on every start; never rotated. |
| Process file | `~/.waymark/app.json` | Process id, app folder and address of the app `waymark start` launched, so `waymark stop` can find it. | Removed by `waymark stop`. |
| Install record | `~/.waymark/install.json` | The app folder the latest `waymark setup` installed to (from 0.7.6), so `start` and `doctor` find a folder chosen with `setup --dir` without `--app-dir`. | Overwritten by the next `waymark setup`. |
| Install record | `APP/.waymark-source.json` | Where `waymark setup` took the source from: the GitHub ref or the local archive, and its SHA-256. | Replaced by the next `waymark setup`. |

The **agent manager** (Ctrl+Shift+M; Shift+Command+M on macOS) and the **insights** dashboard (Ctrl+Shift+D) store nothing of their own: they read the ledger each time they open. Insights metrics, session summaries and recommendations are derived from that ledger, not kept in a separate report database. A file you explicitly export or save remains where you saved it until you delete it.

**Local CAPTCHA reading.** When the ddddocr provider reads a challenge, the image goes to a Python process on this machine (`python/ocr_worker.py`) through a pipe. Waymark writes no challenge image to disk; the ledger records that a challenge was found and how it was handled, not the answer.

**The clipboard.** The default clipboard provider is a per-session clipboard inside Waymark. It never reads or writes your system clipboard unless you switch the clipboard slot to the system provider.

## Deleting

Stop the app first (`waymark stop`, or close its window), then:

| To delete | Do |
|---|---|
| Ledger lines, snapshots and screenshots older than N days | `waymark prune --days N` shows what would go; `waymark prune --days N --yes` deletes it. The ledger is rewritten through a temporary file. |
| The whole trace | Delete `data/electron-audit/`. Waymark creates an empty one at the next start. |
| Sign-ins and browsing data | Delete `data/electron-profile/` (this includes `waymark-session-cookies.json`). |
| Only the session-cookie copy | Delete `data/electron-profile/waymark-session-cookies.json`. |
| One profile's sign-ins and data | Delete `data/electron-profile/profiles/<name>/` (or its `userDataDir`) while Waymark is stopped. |
| Downloads | `waymark downloads delete ID`, or delete `data/downloads/`. |
| Settings | Delete `data/electron-settings.json`; defaults return at the next start. |
| Everything Waymark stored | Delete `~/.waymark` and `APP` (inside `~/.waymark` unless you chose another folder with `setup --dir`), then `pip uninstall waymark-browser` (or `pipx uninstall waymark-browser`). |

**Starting a demo from a clean ledger.** The ledger lives in the app folder, `APP/data/electron-audit/` (on Windows `<app folder>\data\electron-audit\`), not in `WAYMARK_HOME`: a fresh `WAYMARK_HOME` leaves it as it is, and so do old steps such as closed tabs in the Activity panel and the Agent manager. To show only the next run, `waymark stop`, move or delete that folder, then `waymark start`; Waymark creates an empty ledger. Keep `data/electron-settings.json` if you want to keep the interface language.

```powershell
waymark stop
Move-Item "$env:USERPROFILE\.waymark\app\data\electron-audit" "$env:USERPROFILE\waymark-ledger-backup"
waymark start
```

`waymark setup` keeps `data/`, `node_modules/` and `.venv/` when it updates the app and replaces everything else in `APP`, `config/electron.json` included. A changed `audit.retentionDays` or `persistSessionCookies` has to be set again after an update.

## Where page content goes: the model provider boundary

Waymark Browser does not call any language model. It has no model API key and sends nothing to a model provider.

Your agent does. Claude Code, Codex or any other MCP client calls Waymark's tools and receives the results: page text from `read`, element names and field values from `snapshot`, screenshots, download contents, the results of `act`. The agent then sends what it received to the model service it is configured to use, under that service's terms. Whatever a tool returns to your agent can reach that model service.

Ways to keep that boundary narrow:

- Sign in, enter secrets and solve challenges yourself: press **Pause AI** (AI panel → Activity → control card; the AI status pill at the top opens the panel), do it, then **Resume AI**. While paused, every agent read and write is refused, so nothing of the page reaches the agent.
- Password, payment-card and one-time-code fields are shown to agents as `filled (value hidden)`.
- Let agents work in tabs that show only what the task needs, and close the others: agents can list and read any open tab.
- Choose the model service, its data settings and retention for your agent the same way you would for any other content you paste into it.

The demo (`waymark demo`) uses a page on `127.0.0.1` with fake data. Its scripted agent is a local script that calls no model. When you have your own agent fill the demo ticket, that fake data goes to your agent's model service like any other page.

## Limits

- `events.jsonl` and `app.log` grow without a size limit unless you prune them or set `audit.retentionDays`.
- `audit.retentionDays` and `persistSessionCookies` live in `APP/config/electron.json`, which `waymark setup` overwrites on update.
- `waymark-session-cookies.json` holds cookie values in plain JSON, protected only by your user account's file permissions.
- What a person types or clicks in a page is not written to the ledger; pause and resume, settings changes and challenge hand-offs are.
