# Memory: where it goes and what Waymark does about it

## Waymark 0.9 task lifecycle

- **MCP session closes:** Waymark leaves the task and its tabs in place for two minutes. To resume, initialize a new session with the same client identity and call `tabs` with `{"action":"list","groupId":"<original groupId>"}`. This restores the task without opening a tab. `whoami` returns the group ID.
- **A connected task is inactive:** After 15 minutes without a call, Waymark ends the task as `idle`. In-flight calls are allowed to finish. The next tool call on that connection starts a new task. If a session closes, the two-minute reconnect window takes precedence over idle expiry.
- **You stop a task:** The console and `waymark stop <taskId>` end it immediately. An ended task stays in History with its steps and screenshots. The tabs you activated or detached, tabs waiting for human help, and tabs held by a user stay open. Waymark removes their task group when it tidies the task.
- **Memory release:** Closed tabs release live refs and snapshot hashes, viewport CDP sessions, native tab mappings and page-local notices. Finished tasks release their group index, recent page, work and notices. The ledger retains a bounded recent tail and at most four cached time windows of up to 2,000 events each. Task history and screenshots remain on disk.

Set the following in `config/local.json`:

```json
{
  "tasks": {
    "closeTabsOnEnd": true,
    "idleEndMinutes": 15
  }
}
```

`closeTabsOnEnd` is the existing **Tidy on finish** setting (`tidyOnFinish` in the settings API). Set it to `false` to leave tabs and their groups open. Set `idleEndMinutes` to `0` to disable idle expiry. This does not turn off explicit stop or reconnect-grace expiry.

Scripts that pause on purpose (a reader resting like a person for longer than `idleEndMinutes`) can set `tidyOnIdle` to `false` in the settings API or `data/settings.json`. An idle task then keeps its tabs, its group and the session's current tab, and the next call from the same session resumes the same task instead of starting a new one. Stop and done still follow `tidyOnFinish`.

The console API returns `Task.status: "idle"` as a terminal state. Retained tabs have no `groupId` after tidying, but keep `taskId` for History. Idle expiry leaves the MCP connection available for a new task.

### What is left, and tidying it up

**Tabs** in the console (`#/tabs`, also "State and tidy-up" in the desktop window's list of all tabs) shows every tab, how many are loaded, suspended (closed to save memory; id, address and owner kept) and not loaded since a restart, whose task each belongs to, how long it has been idle and why it stays. The pages finished tasks left can be tidied up from there: the list comes first, and only what is ticked in it goes.

- Tabs of a task that is done, stopped or failed are closed. Those of a task that only went quiet are suspended, because its session may come back; after a day they are closed too.
- Kept: tabs a person opened, used or took over, that wait for a person (help, a challenge, a confirmation), with an open file picker, with unsent input or that do not answer, that their address cannot bring back, that are on screen, and those nobody knows the task of. Each tab is judged again right before it goes.
- The API is `GET /api/tabs` and `POST /api/tabs/tidy {"ids": [...]}` (a person's: admin). There is no limit on the number of tabs.

**Suspend idle background tabs** in the settings (`browser.hygiene.idleAgentTabTtlMs`, off by default) does the second part by itself for agent tabs unused that long. It asks the page about unsent input first.

A task that opens a tab per address is told in the reply, at its third page and whenever the number has doubled, how to go on in one it already has. `tabs new` still opens a new tab.

**Pages nobody needs later.** `tabs new`, `navigate` and `read` take `temporary`: `true`, or a number of minutes (10 without one, 1440 at most). Such a tab closes by itself when its task is over or went quiet and nobody has used it for that long.

- The rules are those of tidying up: whatever is kept there is kept here, also a page with unsent input or one that does not answer. It is asked again after the same time.
- It is no longer temporary once a person or another task uses it. Only the task a tab belongs to can call it temporary, and take that back with `temporary: false`.
- A connection that breaks ends nothing: the task has its two minutes to come back, and the page its own time after that. A restart changes nothing about it either.
- With `browser.hygiene` off nothing closes by itself, and the reply says so.

A caller without a name that opens a connection for every call is another task each time. The reply to its first page says that the page stays, how to go on in it by its number and how to close it.

### Measurement and limits

Run `npm run build`, then `npm run bench:memory`. The benchmark uses an isolated desktop profile and loopback port. See [the v0.9 comparison](../bench/comparison.md) for the 40-tab workload and ten close-and-reopen cycles.

- A client without an open MCP event stream or a close request is detected by task inactivity. Closing an ordinary HTTP request is not a session disconnect.
- Ordinary background tabs are not discarded. Electron's [renderer termination](https://www.electronjs.org/docs/latest/api/web-contents#contentsforcefullycrashrenderer) can affect other tabs that share a renderer; [navigation history restore](https://www.electronjs.org/docs/latest/api/navigation-history#navigationhistoryrestoreoptions) is best-effort and does not preserve arbitrary live page state.
- Process isolation and screenshot quality are unchanged. A background tab of the desktop window draws at its full rate while an agent uses it and for 60 seconds after, which costs what the same page costs on screen; after that it is throttled as before.

## Memory pressure across profiles

Each profile in Chrome, Edge or Chromium has its own process tree. Waymark measures all of them together, those on engine shards included, and parks what nobody uses when memory runs short. A parked tab keeps its id, address and owner and loads again on its next use. A parked profile also gets its cookies back, session cookies included; until then they are held in memory only.

| `browser.hygiene` setting | Default | Meaning |
|---|---|---|
| `memorySoftRatio` | `0.85` | From this share of memory in use, idle agent tabs are parked, up to three per run (every `reconcileIntervalMs`). |
| `memoryHardRatio` | `0.93` | From this share, the browsers of idle profiles are closed, longest unused first, until use is below the soft limit. |
| `maxBrowserMemoryMb` | `0` | A budget for all browsers together. The shares above then apply to it as well. `0`: only the memory of the computer or container counts. |
| `idleProfileParkMs` | `300000` | How long a tab or profile must have been unused. `0` turns parking for memory off. |
| `pinnedProfiles` | `[]` | Profiles that are never parked for memory. |

A level ends 5 points below the share that started it. Idle time is measured on a monotonic clock, so setting the computer's clock changes nothing.

These are never parked: a profile with a call, navigation or tab opening in progress; a tab of a working task; an open request for a person, challenge or takeover; a tab a person opened or used, or one on screen; a page its address cannot restore; a page with unsaved input, or one that does not answer when asked. The window used last stays open as well, with the tab used last in it. It goes in its turn only where the browsers are over `maxBrowserMemoryMb`, or have no window at all. If a profile cannot be parked, the next one is tried. Every step is a `system/reconcile` entry in the ledger.

What a person does with their own mouse in Chrome or Edge reaches no part of Waymark, and nothing is put into the page to learn it, because the site could see that. Instead the system is asked right before a tab is parked, tidied up, closed by a filter or given to another agent: whose window is in front, and when somebody last used the mouse or the keyboard. If it is the window of that tab and somebody was there since the tab was opened, the tab is the person's from then on, as one they opened themselves.

- Windows says it for the window and its tab, macOS for the program: of several tabs there any may be the one, so all of them stay for the moment. Linux has no answer; there the window used last is what is kept.
- Only what is in front at that moment is known. A tab that a person read and then left for another window counts as the agent's again, unless something was typed into it that the site has not saved.
- Of the windows of other programs nothing is read, not even the title. If the system gives no answer in time, the tab stays.

`GET /api/health` shows `memory`: the level, the share in use, and `profiles[]` with `memoryMb` and `processes` per browser. Each shard has `memoryMb`. Linux reports proportional set size, macOS resident size, Windows the smaller of working set and private bytes.

Leaks are a separate matter from memory pressure. At each reconcile, Waymark closes pages and service workers of web content that no tab, frame or worker uses. A named profile is recycled, its tabs parked, when more than `rendererSlack` (default `6`) of them stay open, or after `maxOrphansBeforeRecycle` (default `4`) closed pages. A service worker that was ended is no leak: any site may leave one. What is never parked for memory is not recycled either; the next run asks again. The surfaces a browser opens for itself (new tab page, side panels, built-in extensions) are in neither count; their number differs by system and browser. The ledger entry `recycle_context` names what was left in `unownedKinds`.

Limits: the desktop shell's own tabs and a server's default browser count towards the total but cannot be closed on their own. Firefox and Camoufox count towards `appMb`, without a figure per profile, and are not parked for memory.

## Memory improvements introduced before 0.9

Speed and feel come first: nothing here may make a page open, an action, a CAPTCHA or switching tabs slower, or make
the pointer and keyboard less human. Within that, Waymark holds as little memory as it can. Every change below was
measured with the benchmark in `benchmarks/memory/` against the previous release, and the ones that did not pay off
were dropped (listed at the end).

## What a Waymark process tree is made of

| Piece | Why it exists | Can it go? |
|---|---|---|
| Electron browser process | Window, tabs, IPC, and (since 0.6) the agent runtime | No. The runtime now lives here, so there is one JS runtime instead of two |
| Agent runtime (Playwright client, MCP server, local web server, ledger) | Talks to agents, drives tabs | Its separate Node process is gone; its V8 young generation is capped at 2 MB semi-spaces |
| Network service | HTTP stack | Runs as a thread of the browser process instead of a process (`NetworkServiceInProcess2`) |
| GPU process | Compositing, smooth scrolling and video | Kept: software compositing would cost frame rate |
| Renderer: window shell (tab strip, side panel) | The UI you use | Kept; polls the ledger only when it changed |
| Renderer: start page and every tab | The pages | Kept per site (site isolation is a security boundary) |
| OCR worker (Python, ddddocr) | Local CAPTCHA recognition | Loaded when an agent connects, not at launch; OpenCV is not imported unless used; unloaded after 20 idle minutes |

## Changes

1. **One runtime process instead of two.** Until 0.5, `waymark start` ran a Node process that drove Electron through
   Playwright. Electron's main process already embeds Node, so the runtime now runs there (`src/app/inprocess.ts`) and
   connects to the browser over a loopback DevTools endpoint on a random port, as Playwright's Electron launcher did.
   The test harness still uses the external driver (`startWaymark()`), and `WAYMARK_LEGACY_DRIVER=1` brings the old
   layout back. There the window cannot mirror a page of Chrome or Edge, so `auto` engines mean the window's own tabs; a
   profile, rule or `browser.engine` that names another browser still gets it, without a tab in the window.
2. **Smaller young generation for the runtime.** V8 sizes the young generation for servers (tens of MB). The runtime
   allocates small request and response objects, so 2 MB semi-spaces only mean more scavenges of well under a
   millisecond each. Web pages run in renderers and keep V8's defaults. `WAYMARK_SEMI_SPACE_MB` overrides it.
3. **Network service in-process.** One process fewer. `browser.memory.networkServiceInProcess: false` restores it, but then accounts behind a proxy in Waymark's own window can have names looked up on this computer ([proxy.md](proxy.md#what-the-rule-does-not-cover)).
4. **OCR model ready exactly when an agent might need it.** v0.5 started Python and loaded the model on the first
   CAPTCHA, so that CAPTCHA waited for both. Now the model loads in the background the moment any agent talks to
   Waymark (MCP connect, tool call or CLI command), which in practice is seconds or minutes before its first page,
   and is unloaded after `challenge.ocrIdleUnloadMinutes` (20) without agent activity. `challenge.ocrPrewarm:
   "startup"` also loads it at launch; `"off"` restores the old behaviour.
5. **OpenCV only when used.** ddddocr imports OpenCV for its slider, detection and colour-filter helpers. Text
   recognition never touches it, so the worker defers the import until something does (`WAYMARK_OCR_LAZY_CV2=0`
   restores eager import). Same answers, a smaller worker and a faster model load.
6. **The ledger stays on disk.** The runtime keeps only the newest 1,000 entries in memory (was 5,000), counts today's
   actions as it writes instead of scanning, and the dashboards stream the time window they need from disk, skipping
   older lines by their timestamp without parsing them; a parsed window is shared for 15 s and then dropped.
7. **Screenshots never sit in front of the agent.** Trace screenshots are taken beside the agent's next step, at most
   one per tab at a time, written straight to disk as small JPEGs.
8. **No growth over time.** Snapshot hashes were kept for every snapshot ever taken; now only those a live element ref
   still points to are kept.
9. **The side panel reads the timeline only when it changed** instead of fetching 200 entries every two seconds.

## Measuring

```bash
npm run build
node benchmarks/memory/bench.mjs --target waymark                   # this build
node benchmarks/memory/bench.mjs --target waymark --app-dir ../old  # another build (0.5 runs through its Node launcher)
node benchmarks/memory/bench.mjs --target chrome                    # or edge; same pages through CDP
node benchmarks/memory/run-all.mjs --baseline ../old --soak 20      # everything, plus a 20-minute soak; writes report.md
python benchmarks/memory/ocr_probe.py --lazy-cv2 1                  # where the OCR worker's memory and time go
```

Scenarios: cold start, idle, one tab, five tabs (local article pages, or `--sites web` for Bing, Wikipedia, GitHub,
Baidu and MDN), an agent task (snapshot, fill, select, type, click), a first and a second CAPTCHA (ddddocr), restoring
a background tab, pointer smoothness measured inside the page (mousemove events per path and the gaps between them),
`--cold-captcha` (the very first agent action opens a CAPTCHA page) and `--soak N` (N minutes of agent work, memory per
minute). Memory is the private working set of the whole process tree (what Windows Task Manager shows), PSS on Linux,
sampled every second. Waymark's page-open time includes its deliberate 250 ms settle wait and CAPTCHA detection.

## Results (Windows 11, i7-10750H, 64 GB; private working set, median of 3 runs)

| | v0.5.0 | 0.6 branch | change | Chrome | Edge |
|---|---|---|---|---|---|
| Idle (start page) | 196 MB | 154 MB | −22% | 153 MB | 227 MB |
| After an agent task and a CAPTCHA | 428 MB | 378 MB | −12% | | |
| Peak | 432 MB | 379 MB | −12% | | |
| 1 / 5 tabs open, agent connected | 200 / 294 MB | 237 / 330 MB | +18% / +12% | 181 / 243 MB | 191 / 255 MB |
| Cold start to ready | 2.0 s | 1.5 s | faster | | |
| First CAPTCHA (navigate → solved) | 2.07 s | 0.74 s | 2.8× faster | | |
| Snapshot, click, select, typing, tab restore, pointer smoothness | | | unchanged | | |

The one row that goes up is the price of the fast first CAPTCHA: once an agent is connected the OCR worker
(~50 MB) is resident, where v0.5 loaded it only when a CAPTCHA appeared. `challenge.ocrPrewarm: "off"` trades it back.
Per change (one turned back at a time): runtime in its own Node process +41 MB idle and +57 MB after work, and cold
start 2.5 s instead of 1.5 s; network service as a process +8 MB; 32 MB young generation +8 MB after work; eager
OpenCV +8 MB with the OCR worker loaded and 0.4 s slower model load; trace screenshots cost no measurable speed.
In a 15-minute soak the runtime heap stayed flat (45.7 → 43.9 MB).

## Tried and dropped

- **Memory-pressure signal to idle background tabs** (drop decoded images and caches without reloading): no
  measurable difference on Windows with five tabs left for a minute. Removed.
- **One-byte sources for Playwright** (its 7 MB of bundles hold ~200 non-Latin-1 characters in comments, so V8 stores
  them two bytes per character): transcoding at load time cut the runtime heap by 6.3 MB, but the process's memory
  did not move beyond noise. Removed.
- **Handing the idle OCR worker's pages back to Windows** (`EmptyWorkingSet`): private working set unchanged.

- **ONNX Runtime without its memory arena** (`enable_cpu_mem_arena=False`, `enable_mem_pattern=False`): the ddddocr
  model is small; no measurable difference in the worker.
- **GPU in the browser process** (`--in-process-gpu`): no saving worth the risk of a GPU fault taking the window down.
- **Sharing one renderer per site** (`--process-per-site`): saves memory when several tabs show one site, but a busy
  tab would then slow the others on that site; against the speed rule.
- **Smaller young generation for web pages** (renderer `--js-flags`): would slow script-heavy sites.
- **Discarding background tabs** (Chrome's Memory Saver): frees the most, but a discarded tab reloads on return, loses
  unsaved input and invalidates an agent's refs.
