# Plugins: swap any step of the automation layer

Waymark keeps low-level work on the browser side, and each step of that work is a **capability slot** you can fill with your own implementation:

| Slot | Built-in | Config key | Plugin shape |
|---|---|---|---|
| `pointer` | `action.pointer.bezier` | `capabilities.pointer` | trajectory model (below) |
| `scroll` | `action.scroll.incremental` | `capabilities.scroll` | `planScroll({ x, y, viewport, purpose })` returns wheel steps |
| `keyboard` | `action.keyboard.human` (default), `action.keyboard.fast` | `capabilities.keyboard` | `type(page, text)` / `invoke({ page, text })` |
| `pacing` | `action.pacing.human` (default), `action.pacing.off` | `capabilities.pacing` | `delay(context)` → ms |
| `idle` | `idle.adaptive` (default), `idle.drift` | `capabilities.idle` | `plan(scene)` → steps |
| `ocr` | `challenge.ocr.ddddocr` | `capabilities.challengeOcr` | image in, text out |
| `notifier` | `notifier.webhook` | `capabilities.notifier` | `notify(notice, channel, signal)` → `{ok}` ([below](#notifier-provider)) |
| `sync.storage` | `sync.storage.folder` (default), `sync.storage.webdav`, `sync.storage.s3` | `capabilities.syncStorage` | `open(settings, secrets)` → a store of sealed bytes ([sync](sync.md#another-storage)). The slot is what a person is offered first; each synced profile keeps the storage it was set up with, and an agent cannot change it |
| `clipboard` | `action.clipboard.virtual`, `action.clipboard.system` | `capabilities.clipboard` | `read` / `write` / `invoke({ page, text })` / `clear` |
| `discriminator.content` | `discriminator.content.heuristic` | `capabilities.discriminatorContent` | `scoreContent` |
| `discriminator.risk` | `discriminator.risk.heuristic` | `capabilities.discriminatorRisk` | `assessRisk` |
| `policy.browser` | `policy.browser.declarative` | `capabilities.policyBrowser` | `planSteps` |
| `policy.safety` | `policy.safety.structured` | `capabilities.policySafety` | `assessAction` |
| `policy.input` | `policy.input.structural` | `capabilities.policyInput` | `planInput` |
| `session.cadence` | `session.cadence.adaptive` | `capabilities.sessionCadence` | `planCadence` |

See [slot requirements](../src/capabilities/slots.ts) and [defaults](../src/capabilities/local.ts). Change the risk provider in local settings. The MCP `plugins` tool cannot switch it.

A module can also bring a [channel](channels.md): a way to look at and work on something other than tabs. It fills no slot.

Plugins are JavaScript modules or separate processes in any language, such as a Python model trained on your own data. Pick the active provider of each slot in the console (**Settings → How it acts**), in config, or with `POST /api/settings {"slots": {"pointer": "...", "ocr": "..."}}`.

## Pointer model contract

The optional [Python pointer example](../examples/plugins/pointer_model.py) adapts Ben Land’s
[WindMouse implementation](https://ben.land/post/2021/04/25/windmouse-human-mouse-movement/).
It runs as a separate process and carries its own [GNU GPL version 3 licence](../examples/plugins/pointer_model.COPYING).
Keep the source and licence together when redistributing the example.

A pointer model computes a path. It never touches the page. Waymark sends it a request:

```json
{ "from": { "x": 12, "y": 40 }, "to": { "x": 640, "y": 380 },
  "viewport": { "width": 1280, "height": 800 }, "target": { "width": 96, "height": 32 }, "purpose": "click" }
```

`target` is the size of the element pointed at, when there is one. `purpose` is `click`, `hover` or `ambient` (idle wandering, which never clicks). The model returns samples:

```json
[ { "x": 30.5, "y": 51.2, "dt": 9 }, { "x": 58.1, "y": 70.4, "dt": 8 }, ... ]
```

- `dt` is the pause in milliseconds before the next sample. It is clamped to 0–250.
- At most 2000 samples are accepted. Waymark always finishes exactly on the target.
- For clicks, `pressMs` sets the button hold time (0–400 ms).
- If a model throws, times out or returns invalid points, Waymark logs a warning and uses the built-in Bézier path, so the agent's action still succeeds.

Waymark replays the samples through its own input pipeline. Events go only to the target tab, never to your desktop cursor. Every ledger entry records the model `id` and `version` that produced the input.

## JavaScript module

```js
// my-pointer.mjs
export default {
  manifest: { id: 'action.pointer.my-model', version: '1.0.0', description: 'What it does' },
  trajectory({ from, to, viewport, purpose }) {
    return [/* { x, y, dt } */];
  },
  pressMs: () => 80              // optional
};
```

A module can also export an array of models, or a factory `({ config }) => model | model[]`. Factories may be async, which suits loading weights. If a module exports a full `CapabilityProvider` (`{ manifest, invoke }`), it is registered as-is. Such a provider in the pointer slot presses the button itself: it lists the ones it can press as `buttons: ['left', 'right']` and reads `input.button`. Without the list a right click is refused with `UNSUPPORTED`, never sent as a left one. See [`examples/plugins/pointer-minimum-jerk.mjs`](../examples/plugins/pointer-minimum-jerk.mjs).

## External process (Python or any other language)

The process reads one JSON request per line on stdin. It answers with one JSON line on stdout, echoing the request `id`:

```json
{ "id": 7, "points": [ { "x": 1, "y": 2, "dt": 8 } ], "pressMs": 70 }
```

Reply `{ "id": 7, "error": "..." }` to fail that request. The process starts on first use and is reused afterwards. Each request times out after `timeoutMs` (default 2000). Stderr goes to the app log. See [`examples/plugins/pointer_model.py`](../examples/plugins/pointer_model.py).

## Enabling plugins

Add them to `data/electron-settings.json` (per machine) or `config/electron.json` (shipped defaults):

```json
{
  "capabilities": {
    "plugins": [
      { "module": "./examples/plugins/pointer-minimum-jerk.mjs" },
      { "id": "action.pointer.windmouse", "command": ["python", "examples/plugins/pointer_model.py"],
        "description": "WindMouse path from a Python process", "timeoutMs": 2000 }
    ],
    "pointer": "action.pointer.minimum-jerk"
  }
}
```

Restart the app. New providers appear under **Settings → How it acts** in the console and are listed by the MCP `capabilities` tool. Choose one there, or call:

```bash
curl -X POST -H "content-type: application/json" -d '{"slots":{"pointer":"action.pointer.windmouse"}}' http://127.0.0.1:9510/api/settings
```

The choice is saved to the settings file.

## CAPTCHA / OCR solver

An `ocr` provider receives the cropped challenge image (PNG) and returns the answer. The browser types the answer itself. The answer never reaches the model context, and the ledger records only its length.

- **JS module**: export a provider `{ manifest: { id, version, kind: 'challenge', runtime: 'node', dataEgress: 'local-only', description }, invoke(png) => ({ text }) }`.
- **Process**: add `"kind": "ocr"` to a `command` plugin. Requests are `{"id": 3, "image": "<base64 PNG>"}` and replies are `{"id": 3, "text": "A7B2"}`. See [`examples/plugins/ocr_solver.py`](../examples/plugins/ocr_solver.py), which runs ddddocr's beta model and is easy to swap for your own engine.

Answers longer than 128 characters are rejected. If the solver fails, the challenge moves on to the AI step, exactly as when the built-in OCR fails.

```json
{ "capabilities": {
    "plugins": [{ "id": "challenge.ocr.ddddocr-beta", "kind": "ocr", "command": ["python", "examples/plugins/ocr_solver.py"] }],
    "challengeOcr": "challenge.ocr.ddddocr-beta" } }
```

### Sliders, ordered clicks and animated images

These challenges need more than one still image in and one string out. Waymark takes the frames (before and while
holding a slider handle, or over a few seconds for a prompt that plays), and asks the provider through
`vision(op, payload)`; it does the pointer work itself. The built-in ddddocr worker implements all four operations. A
JS module provider that implements `vision` takes them over; a provider without it reads text only, and these
challenges go to the AI step. Images are base64 PNGs, coordinates are image pixels.

| `op` | Input | Output |
|---|---|---|
| `classify_frames` | `frames`: one image over time (characters blinking in one by one) | `text` read from all frames merged into one |
| `reveal` | `before`, `frames`: the slider image before and while the handle is held | `regions`: what the press revealed (piece, gap) as `{x, y, w, h, area}` |
| `slide_match` | `piece`, `background`, and `rest`: where the piece lies on that background now, as `{x, y, w, h}` | `box`: the gap it fits into, as `{x, y, w, h}` with its left edge in `x`, or `null`. `rest` itself is never the answer. Up to 0.43 this was `target`, which is not read any more |
| `click_plan` | `frames`, `times`, `canvas` and `prompt` regions, optional `tokens` (targets the page spells out) and `exclude` (the instruction text) | `points` to click, in order |

`click_plan` in the built-in worker: a prompt that plays is split into its items in order, starting after the longest
pause, so sampling that began mid-cycle still gets the order right; a still prompt is split by the detector. Each
item is matched to a detected character by its text first, then searched for by shape at several sizes and slight
rotations, then by the closest detected shape.

## Keyboard provider

A `keyboard` provider enters text at the caret of the focused control. `fill`, `type` and the text part of every form action go through it. Export an object with a `manifest` (kind `action`) and `type(page, text)`, plus `invoke({ page, text })` calling the same thing. It appears in the keyboard slot automatically.

The built-in `action.keyboard.human` presses each key for a log-normal hold time, waits a log-normal gap between keys with longer pauses at word breaks and occasional thinking pauses, presses some keys before the last one is up, mistypes a neighbouring key about 2% of the time and corrects it with Backspace, and enters non-ASCII text such as Chinese through the input method rather than as individual keys. How fast, how long and how often overlapping comes from the [habits of the profile](profiles.md#habits-how-a-profile-types-and-points). Whatever you set in `browser.typing`, for a site, for a profile or for a call wins over them:

```json
{ "browser": { "typing": { "dwellMedianMs": 105, "gapMedianMs": 120, "overlap": 0.25, "typoChance": 0.02 } } }
```

A `fill` or `type` that names no `speed` keeps this pace as long as the text fits into half of the time its call has left (the server gives a tool call 120 seconds, or longer when `deadlineMs` asks for it). A longer text goes in at the first faster tier that fits: `normal`, `fast`, `burst-paste`, then `instant`. The ledger names the tier that was used (`typingTier`). A `speed` or `typing` in the call always holds.

`overlap` is the share of key pairs, 0 to 1, in which the next key goes down before the last one is up; 0 turns it off. A typing model that returns steps can plan it too: a `key` step with a negative `gapMs` has the next key go down that long before this one is up. Only two different letters, or a letter and a space, overlap; for anything else the gap counts as 0.

`action.keyboard.fast` is the pre-0.4 behaviour (instant key presses 8 ms apart). It is quicker, and much easier to tell apart from a person; see [the AgentShield benchmark](benchmark-agentshield.md).

## Notifier provider

A `notifier` provider sends the [messages for people](notifications.md). Export an object with a `manifest` (kind `notification`) and `notify(notice, channel, signal)`; a `command` plugin with `"kind": "notifier"` gets `{"id": 3, "notice": …, "channel": …}` and replies `{"id": 3, "ok": true}`. `notice` is `{title, lines, link, urgent, facts}`, already in the person's language and without page content. `channel` is the entry of `notifications.channels`, address and secret included, so pick this provider yourself: an agent cannot. Return `{ok, status?, code?, error?, again?}`; `again: true` means that nothing arrived and it may be tried once more. The check of private addresses belongs to the built-in provider, so a provider that opens addresses has to make its own.

A new service with a webhook needs no plugin but one entry in `src/capabilities/webhookFormats.ts`: its host names, its body and how it says that it refused.

## Pacing model

Before each agent step starts, the pacing model returns how long to wait. Export `{ manifest, delay(context) }`; it appears in the pacing slot automatically. Waymark clamps the answer to 0–8000 ms, writes it to the ledger entry as `pacedMs`, and treats a model that throws as 0 ms, so pacing never blocks the agent.

`context` never contains the page:

| Field | Meaning |
|---|---|
| `kind` | the `act` kind (`click`, `fill`, `type`, `select`, …), `navigate`, `field` for the pause between fields of one `fill`, `batch-step` for the pause between steps of a `batch`, or `requested-wait` for a `wait_jitter` step without `ms` |
| `sinceObservedMs` | time since the agent received this page's state (the result of its previous call) |
| `shownLines` | lines the agent was shown in that result, a rough measure of how much a person would read |
| `commit` | the target looks like a commit step: submit, next, confirm, pay, sign in |
| `index` | field position within a `fill`; for the two batch kinds, the step's position in the batch |
| `block` | batch kinds only: the number of the batch within the session, from 1 |

The built-in `action.pacing.human` adds what a person would need: a log-normal reaction per kind (about 0.85 s before a click, 1 s before a fill), 90 ms reading time per line shown (capped at 2.2 s), 0.3–0.9 s extra before a commit step and about 0.5 s between fields. It subtracts the time the agent already spent, so an LLM that takes several seconds per step waits for nothing and a fast one is slowed to a human pace. Tune it with `browser.pacing`:

```json
{ "browser": { "pacing": { "reactionMs": { "click": 700 }, "readPerLineMs": 60, "fieldGapMs": 400, "batchGapMs": 240 } } }
```

Pauses in a batch are short (a median of `batchGapMs`, kept within 110–680 ms) and do not depend on the agent's own time. Every automatic pause goes through this slot, so with `action.pacing.off` a batch has none. A `wait` or `wait_jitter` with `ms`, a readiness wait and an `expect` timeout are the caller's and stay. The batch result reports `jitterMs` (what the model answered) and `sleptMs` (how long it took) per step, and both sums in `pauses`.

`"seed": "run-1"` makes the built-in model repeatable: a delay then depends only on the seed and on its place in the run (batch, step and kind, or for other pauses how many of that kind came before), not on time or order. A new session starts counting its batches at 1 again.

`action.pacing.off` starts every step immediately (the pre-0.5 behaviour). See [`examples/plugins/pacing-fixed.mjs`](../examples/plugins/pacing-fixed.mjs).

## Idle planner

While the agent thinks, the idle planner decides what the pointer does. Export `{ manifest, plan(scene) }` returning a list of steps; it appears in the idle slot automatically. The **Ambient pointer** switch turns idle behaviour on and off; this slot decides what it does.

`scene` describes the page without exposing it: viewport and pointer position, `sinceAgentMs`, scroll position, `spots` (points on plain background or text with nothing interactive under them), `text` (visible text blocks), `fresh` (elements that appeared in the agent's last result), `links` (same-origin links that can be visited and returned from) and `allow`, which says whether the page allows idle clicks, scrolls and visits right now and why not.

Steps:

```json
[{ "type": "move", "x": 400, "y": 300 }, { "type": "pause", "ms": 600 }, { "type": "click", "x": 400, "y": 300 },
 { "type": "scroll", "dy": 240 }, { "type": "visit", "link": 0, "dwellMs": 2500 }]
```

Waymark runs the steps through the pointer slot and checks each one again before running it: a click only lands on page background, a visit only follows a link that is still under the pointer and not a risky one (sign out, delete, pay, submit, download and similar). The page decides what is allowed. Pages that look like part of a flow (checkout, sign-in, applications, appointments, payments), sites listed in `browser.ambientMouse.protectedSites`, pages the agent is waiting on and pages with unsaved input, sensitive fields, an open popup or a focused field are never left. Flow pages, protected sites, open popups and focused fields get no idle clicks either.

A page the agent has acted on (a click, typing, an upload or a page script) is not left until its next document loads.

Whatever the planner did is undone before the agent's next call. A call that arrives mid-step interrupts it, waits until the page is back, and then runs. Idle behaviour is never left running beside an agent call: a tick that runs past 20 s is told to stop and still undoes itself before the next tick or call, and each of its page operations is cut off after 8 s, so the wait always ends; a tick cut off part-way through a step is still recorded, with `detail.cutOff` naming the step. The return never overrides someone else's navigation: if the page has gone elsewhere since the visit (the user, the page itself) or someone holds it, Waymark leaves it there, records `restored: "skipped"`, and the agent's next snapshot, read or act result carries `idle: { restored, url, agentUrl, reason }`. Idle clicks land only on page background: never on interactive elements, ARIA widgets, a pointer cursor, navigation attributes such as `data-href`, or inside a card (a box smaller than half the view that holds a link, button or image, or whose class names it a card, item, cover, feed...), because SPA cards open on a click anywhere inside them. A visit goes back to the page the agent left: from the back/forward cache with every field and ref intact, or rebuilt, in which case its elements are new ones and refs from before the visit are stale (`STALE_REF`). If a page cannot be brought back intact, its origin is never visited from again in that session. Ledger entries are `mouse.ambient` (pointer only), `idle.click`, `idle.scroll` and `idle.visit`, with the steps taken and how the page was restored; they are kept out of the agent's activity counts.

The built-in `idle.adaptive` looks at what just appeared, sweeps the pointer along text as if reading, rests, clicks empty page, scrolls a little and back, and now and then (at most once every 45 s) opens a link for a few seconds. After two minutes without an agent call it only drifts now and then. `idle.drift` is the pre-0.5 behaviour: the pointer drifts over page background and never clicks. See [`examples/plugins/idle-reader.mjs`](../examples/plugins/idle-reader.mjs).

Three rules come before the planner, so no planner can override them:

- **Live consoles get no idle input at all**, not even pointer moves or wheel turns. A page counts as one when any of its frames shows a terminal surface (a character or pixel screen fed by an invisible keyboard sink, or a large focusable canvas) or it holds a WebSocket it both sends on and receives from. This is read from the page's structure, never from its address. The answer stands until the tab leaves the origin, and the ledger names it once: `idle.skip` with `reason: "live console"` and the `signal`.
- **Idle behaviour ends with its agent.** It stops when the task that owns the tab ends, and when no agent has used the tab for `agentInactiveMinutes` (default 5, from 1 to 1440). A tab no agent has used gets none.
- **What an action opened stays open.** Many menus close when the pointer or the focus goes elsewhere. While a menu, a dialog or a popover that came with the agent's last action is on show, nothing moves; nor does it between an action and the first look at the page after it. The ledger names it as `idle.skip` with `reason: "what the last action opened is on show"`.

```json
{ "browser": { "ambientMouse": { "protectedSites": ["mail.example.com", "/bank\\./"], "agentInactiveMinutes": 5 } } }
```

Both can also be changed in the console under **Settings > Automation plugins**, or with `POST /api/settings` (`protectedSites`, `agentInactiveMinutes`). The console keeps its list in the settings file; sites from the config file are shown there and stay in force.

## External pacing and idle processes

Pacing models and idle planners can also run as processes, with the same JSON-lines protocol as pointer models. Set `kind` to `pacing` or `idle`:

```json
{ "capabilities": { "plugins": [{ "id": "action.pacing.mine", "kind": "pacing", "command": ["python", "pacing.py"] }], "pacing": "action.pacing.mine" } }
```

A pacing request is `{ "id": 1, "context": { ... } }` and the answer `{ "id": 1, "delayMs": 900 }`. An idle request is `{ "id": 2, "scene": { ... } }` and the answer `{ "id": 2, "steps": [ ... ] }`.

## Clipboard provider

Export an object with a `manifest` (kind `action`), plus `invoke({ page, text })` (paste into the focused element), `read()`, `write(text)` and `clear()`. It appears in the clipboard slot automatically.

## Workflow plugins

A workflow is a JSON manifest in `./plugins`, `examples/workflows` or `ecosystem.pluginsDir`. `waymark plugin list`, `inspect` and `validate` only read files; they never run a plugin's code.

- **Tracks.** Each step runs on the `read` track (default) or the `write` track. On the read track only `navigate`, `read`, `snapshot`, `auth_check`, `sleep`, and the `scroll` and `hover` actions are allowed. A click always needs `"track": "write"`, because no label proves that it is harmless.
- **Accounts.** A `navigate` step opens the track's profile; the following steps on that track stay in that profile's tab. A step whose tab belongs to another profile fails without acting. The run reports the tabs it opened and leaves them open.
- **Limits.** `maxWritesPerHour` counts write actions per profile, before they run. A sign-out, a challenge or a risk signal stops the profile. Both survive a restart (`workflow-breakers.json` beside the audit folder). Clear a stopped profile in Settings under Profiles. The MCP `profiles` action `reset_breaker` requires admin access. The `plugins` action `breaker_reset` is refused.
- **Texts for readers.** What a step enters on the write track is judged before (`contentMinScore`, 0.45 unless the workflow says otherwise; 0 judges nothing). Generated text full of stock phrases, or very short, stops the run. A step that fills a form says `"content": false`: its values are entered as given and shown to no check, which may be a model on another computer.
- **Code.** To run code, name a module in the manifest: `"module": "./my-workflow.mjs"`, exporting `run(ctx)`. The file must be in the manifest's folder and may import only `node:` built-ins. It runs only after you add its hash to the settings file, which holds at once, without a restart. A hash taken out again is no longer trusted from then on:

```json
{ "ecosystem": { "trustedModules": ["<sha256 from: waymark plugin inspect my-workflow>"] } }
```

Any change to the module or its manifest changes the hash and needs your approval again. A trusted module runs with your user's permissions and full access to the browser.

`ctx` holds `runtime` (the browser), `manifest`, `dryRun`, `profileFor(track)` (the profile the manifest gives a track), `dwell()` (one pause of `dwellMsRange`) `folder` (a folder of this run for files it makes; a temporary one outside a schedule) and, in a scheduled run, `signal`. What `run` returns is the result.

- **On a schedule.** A plan with `"module": "my-workflow"` in place of a `url` runs the module at its times, under the same trust: the hash is checked when the plan is saved and before every run. What it returns is kept in the run history as JSON, whatever its size (above 256 KB the whole is in a file beside the record), and a thrown error marks the run as failed. With `summary`, one sentence, and `blocks` (`table`, `markdown`, `metrics`, `link`, `image`, `file`) it says what the card of the schedule shows; `rows` alone is a table, as before. Up to three modules run side by side (`ecosystem.modulesAtOnce`), never one module twice, so two modules that write the same file need times apart or the number 1. A module keeps each site until it ends; when two would wait for each other, the later one gets an error with `code: "SITE_DEADLOCK"`. Navigations through `ctx.runtime` wait for their turn on a site, as those of other schedules do. An answer that asks for a person or for less (403, 429, a sign-in page, a challenge) throws an error with `code: "SITE_PUSHBACK"`, a visit to a site that is resting one with `code: "SITE_PACED"`; both name the `origin`, `until` and `retryAfterMs`. When the time limit is reached `ctx.signal` aborts and further calls to `ctx.runtime` are refused; `ctx.deadline` is that time in milliseconds since 1970, for a module that wants to stop before it. Beside its rows a module may return `more: true` (it stopped with work left), `next` (a date before which nothing new can be there) and `done: true` (its work is done for good, which switches the schedule off). `waymark run my-workflow --until 50m` runs a module once, without a schedule, and closes everything afterwards. See [scheduled workflows](scheduled-workflows.md).

## Trust

Plugins run with your user's permissions inside the Waymark process, or as a child process you configured. Only load code you trust. The model interface is deliberately narrow (coordinates in, coordinates out), so a model never needs page or account access.

## Installing from the console

The example providers in `examples/plugins/` are also plaza packages (`*.waymark.json`): Console → Capabilities installs, tries, activates, updates and rolls them back without editing this file or restarting. A provider of your own becomes one with a `waymark-package.json` beside it in a folder listed in `ecosystem.plazaFolders` ([plaza.md](plaza.md)). `capabilities.plugins` keeps working as before.

## Roadmap

Planned slots: scrolling, and slider or click-order challenge solvers. Pull requests are welcome.
