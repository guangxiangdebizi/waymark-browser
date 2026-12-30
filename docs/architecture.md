# Technical architecture

[简体中文](architecture.zh-CN.md)

## 1. Module boundaries

| Layer | Target directories | Responsibilities | May depend on |
|---|---|---|---|
| L0 core | `src/core/` | Shared types, errors, configuration loading and normalization, option types, localization, pure utilities and interfaces between layers | No lower layer. Node standard library and third-party packages are fine. |
| L1 audit | `src/audit/` | Audit log and caller identity | core |
| L2 capabilities | `src/capabilities/`, `src/sync/storage/` | Capability providers, registry, plugins and storage for sync | core, audit |
| L3 browser | `src/browser/` | Sessions, tabs, actions, perception and downloads for the `browser.cdp` channel. A future desktop channel belongs in a sibling `desktop` directory. Neither imports the other. | L0–L2 |
| L4 domain | `src/tasks/`, `src/challenge/`, `src/insights/`, `src/sync/`, `src/channels/` | Tasks, human assistance, challenge states, statistics, [channel registration and selection](channels.md) and profile sync between computers. The browser accesses sync only through `src/core/syncPorts.ts`. | L0–L3 |
| L5 adapters | `src/mcp/`, `src/http/`, `src/web/` | MCP tools, HTTP routes and HTML rendering | L0–L4 |
| L6 entry | `src/index.ts`, `src/app/` | Startup, dependency wiring and the Electron main process | L0–L5, without direct imports from `web` |

> **2026-12-27 · 0.40.2** — The domain layer also includes `src/schedules/` and `src/ecosystem/`. See `.dependency-cruiser.cjs` for the enforced mapping. The figures under `ab84a6d` below describe that revision only.

### Where to put new code

- Choose by responsibility. Keep option types, configuration normalization and cross-layer interfaces in `core`. A capability provider that needs a page gets only the operations it needs through a narrow interface defined in `core`.
- Put application state and rules in the domain layer. Translate MCP and HTTP arguments in their respective adapters. Render HTML in `web` and start and wire processes in the entry layer.
- To observe and control a new kind of target, such as a desktop window or phone, add a channel. Avoid `if (desktop)` branches at call sites. The channel contract in `src/core/channel.ts` contains types only, enforced by the `types-only` check in `lint:arch`. MCP routes `act`, `snapshot` and `screenshot` through `src/channels/Channels.ts`. Engine providers sit under `browser.cdp` in the same registry.
- To read a page, use `evalInIsolatedWorld` from `src/browser/perception/isolatedTarget.ts`. Let `src/browser/protocol/framePool.ts` manage DevTools. It keeps one session per tab and one isolated world per document. Each read takes one `Runtime.evaluate`. The pool handles navigation, iframe process changes and context IDs reused by new processes. Scripts stay out of the page's own world. The session enables no domains and sets no emulation values. It disconnects after a minute without inspection, leaving the identity session alone. Write protocol logic against the narrow interface in `src/core/cdpPort.ts`. Test offline with `tests/helpers/FakeCdpPort.ts`.
- Until migration, treat top-level `types.ts`, `errors.ts`, `config.ts`, `i18n.ts`, `profiles.ts` and `platform.ts` as core and `server.ts` as HTTP.
- Keep OS differences in `src/core/platform/`. The `HostPlatform` interface has implementations in `win32.ts`, `darwin.ts` and `linux.ts`. Use `host` exported by `src/platform.ts`. It covers modifier keys for editing shortcuts, process start times and commands, and stopping process trees. Extend it when new differences arise so callers need no more `process.platform` branches. On Windows, `describeProcess` starts PowerShell. Call it only if a process still holds the PID in the lock file.

### Enforced rules

1. **Dependencies.** `npm run lint:arch` rejects upward dependencies and cycles. Imports within a layer are allowed, but only HTTP may import web from outside web, and capabilities may never import browser. This includes type-only imports. After fixing old violations, shrink the baseline with `npx depcruise --config .dependency-cruiser.cjs --baseline --baseline-mode shrink-only src`.
2. **Size.** Split TypeScript in `src/` and Python in `cli/src/` by responsibility. `npm run lint:size` names files over 800 lines and rejects files over 1,000. TypeScript function bodies may have at most 80 lines. Existing exceptions cannot grow. Lower a baseline when an exception shrinks. Remove its entry when it meets the limit or disappears.
3. **State.** The AST checks in `scripts/state-gates.mjs` run under `npm run lint:arch`. Write settings only through `src/core/secrets/`, replacing proxy credentials and subscription URLs with references first (`no-plaintext-secret-write`). Only stores in `SQLITE_STORES` may open SQLite (`no-raw-sqlite-outside-stores`). Register each in `src/core/state/registry.ts`.
4. **Contracts.** `tests/contract_profile_ssot.test.ts` takes every profile field through creation, editing, copying, trash, restoration, export and import. `tests/contract_release_docs.test.ts` checks MCP server and lockfile versions, the README tool table and repository paths in backticks. `tests/contract_state_gates.test.ts` covers state checks. Earlier tests cover policies for every route and tool (`tests/access_policy.test.ts`), three version numbers (`tests/npm_launcher.test.ts`), error codes and CLI exits (`tests/page_target.test.ts`) and registration of every state filename in the source (`tests/state_upgrade.test.ts`).
5. **Keep the main thread available.** One thread answers all requests. Never synchronously read, write or delete a whole directory or ledger on it. Use `inThread` in `src/core/thread.ts`, `removeTree` in `src/core/files.ts` for directories, or batches with `node:fs/promises`. For expensive counts, `src/core/lastCount.ts` returns the previous count and timestamp, then recounts in the background. `tests/issue_262_regression.test.ts` rejects new synchronous traversals. `tests/fixtures/mainThread.ts` explains each exception.

### Measurements at `ab84a6d`

Run `node scripts/archscan.mjs` from the repository root. At this revision the scan counted 64 TypeScript source files and 12,029 lines. Core had 620 lines, audit 596, capabilities 418, browser 4,854, domain 2,276, adapters 1,785 and entry 1,480. The largest file was `src/browser/BrowserRuntime.ts` at 2,547 lines.

Five function bodies reached 150 lines. They were `startServer` (317), `createMcpServer` (279), `BrowserRuntime.capture` (209), `attachTaskApi` (205) and `computeInsights` (153). The dependency graph had two cycles. One included eight files, among them `types.ts` and `config.ts`. The other joined `server.ts` and `tasks/api.ts`. Capabilities referenced browser seven times and browser referenced capabilities eight times.

### 1.1 When a page stops answering

After a tab requests the next document and before the site responds, Chrome holds DevTools commands for the old page. Scripts, DOM queries and frame tree requests stall across sessions. Input, screenshots and opening other addresses still work. We observed this in Chrome 159. Playwright sets no timeout on script evaluation and can wait indefinitely.

- `src/browser/session/nextDocument.ts` records which document each tab awaits and when the wait began. Other modules can look up the cause of the silence.
- `Answering` in `src/browser/session/answering.ts` limits the whole operation. It stops waiting when the document is late, the page goes silent for 15 seconds (three times `actionTimeoutMs`), the browser exits or the call ends. It wraps `act` and all observation calls (`looking.ts`), so new scripts inherit the limit. Abandoned work may still run. Call `watch.check()` before writing to the ledger or changing state.
- If input went out before the page stopped answering, `act` returns `ok: true`, `outcome: "unknown"`, `dispatched: "all"` and `waitingFor {url, ms}`. A requested `expect` also reports failure. `batch` stops here. If no input went out, the result is `TIMEOUT` with `dispatched: "none"`.
- Without `expect`, the next document gets the usual `actionTimeoutMs` (5 seconds). With `expect`, allow 2 seconds plus the caller's `expect.timeoutMs`. `wait` and `evaluate` have their own limits.
- Release the tab as soon as the call ends. File chooser listeners, input sequencing and locks need no stalled script to finish.

## 2. How an action runs

1. `snapshot` assigns short-lived `ref` values to visible interactive elements. It saves the snapshot text, element semantics and SHA-256.
   - A ref always identifies a single DOM node. The runtime issues increasing numbers per tab across navigation, iframes and reloads. Each document remembers node numbers in a `WeakMap`.
   - The map lives in the document's isolated world (`src/browser/perception/refWorld.ts`). The page sees no attributes or global names. Snapshots, safety checks and the executor use the same map. Clones and old markers restored by the page have no entry. If the original node disappears, return `STALE_REF`. A content script selector engine enters the same world Playwright uses to locate elements. Call `openRefWorld` for each newly connected browser context. Firefox follows the same path.
   - Open dialogs come first (`openDialogs.ts`). A dialog must identify itself as one, occupy space and pass a hit test where drawn. A covered dialog does not count. Its iframes follow it. `scope: "viewport"` limits output to the screen. `maxElements` caps the count, favoring dialogs, then visible elements, then the rest. `leftOut` describes omissions. Its `rest` handle continues the same snapshot without another page read. Capture is always complete. Diffs, loop detection and the ledger use the full capture (`snapshotView.ts`).
   - If a page was rebuilt during an idle visit, old refs expire. Matching paths cannot transfer them to new elements. After a restart the runtime resumes numbering an existing tab from the document's last number (`refRegistry.ts`).
   - First recognize declared controls such as HTML inputs, ARIA control roles and editable regions (`contenteditable` with or without a value). For an undeclared `div` or `span` look for its own press listener via CDP, keyboard focus via Tab, or a hand cursor with a successful hit test. Choose the innermost supported target when nested. List rows individually when a panel handles their events. Ignore page-wide delegation and overlays. These rules use no text, class or site heuristics. The role is `clickable`. See `src/browser/perception/clickables.ts` and `clickListeners.ts`.
   - Open shadow trees count as part of the page for snapshots, `read`, `grep`, text and selector queries, safety checks and uploads. The same applies to `expect` text and selectors, `act select` options (even in another shadow root), `readyWhen: {readable: true}` and text compared by loop detection. Names and containment follow the visible structure including slots and hosts. A selector matches separately in the document and each shadow root. It cannot cross boundaries. Closed roots are inaccessible. All traversal uses `src/browser/perception/deepDom.ts`.
   - An element is visible if the boxes it is laid out in leave something of it to see. Its parents alone do not decide. A fixed menu, an absolute one and the top layer leave a box that clips. A control without a box of its own stands where its content is. `src/browser/perception/visibility.ts` decides this for snapshots, queries and aiming alike.
   - If an upload area has several hidden file inputs, show their order and distinct identifiers, for example `(upload: Upload cover; 2 of 2: replace)` or `folder`. Check allowed paths first. For a query, compare each input's `accept` with the file type. Use the sole suitable match. A tie returns `AMBIGUOUS_TARGET`. `nth` still counts all matches.
   - Engines without CDP, such as Firefox, cannot inspect listeners. They rely on the cursor, `tabindex` and the `onclick` attribute.
   - A single `type` or `fill` can enter a verification code split across one-character boxes. When the current box fills and that keystroke moves focus to the next empty box in the group, input follows it. Restore focus after unrelated changes. `src/browser/perception/splitFields.ts` groups boxes by length limit, size and position alone. Treat their contents as secrets and omit them from snapshots, results and the ledger.
   - `src/browser/perception/labelText.ts` supplies the same names for snapshots, name queries, field extraction with `read` and safety checks. A wrapping label excludes the control's own options and content. Another dropdown in the label contributes only its selected option. Another text field contributes no typed value because names enter the ledger and filled values must stay out. Text that is not rendered is no part of a name, and a space parts what stands in blocks of its own.
   - A press meant for a tick box, a radio button or a switch, or for a label, lands on the control itself, on what is drawn for it, or on a part of its label that belongs to nothing else, in this order. A link, a button or another field in the label keeps a press for itself, and a piece of text of its own may be a link by script alone (`placesOf` in `src/browser/perception/aimPoint.ts`). Where there is no such place the reply names what lies there and nothing is pressed.
   - The field type determines how to fill it. Refs, selectors, role and name, current focus, `batch` and saved scripts all use `src/browser/actions/fillField.ts`. Only `src/browser/perception/fieldKind.ts` maps elements to fields and types. Set dates, times, colors and sliders as complete values. Reject invalid values before sending input and explain the required format.
   - Editable regions appear as `textbox … empty` or `filled value="…"`. Only the caller sees the content. The ledger records just `filled`.
   - A line also gives the state a person can see: `checked`, `mixed` or `unchecked`, `selected`, `current`, `pressed`, `disabled`, `read-only` and `invalid`, the range of a slider and every choice of a multiple list. A custom combobox shows its value, never the option the arrow keys are on.
   - For controls that share role and name, such as the `Delete` button of each row, the ref world keeps what the row said when the caller last saw it (`src/browser/perception/rowContext.ts`). If the page has put other data into the row, an act on the ref returns `TARGET_DRIFT` with `expected` and `actual`. It does so once. Repeating the act means the new row. Changes reported by an act do not renew what the caller knows. A full snapshot does.
2. `act` originally accepted only a `ref` and semantic arguments. Filled values and OCR answers stay out of audit text.

   > **2026-12-27 · 0.40.2** — `src/mcp/tools/actions.ts` also accepts target queries and coordinates for applicable actions. See the targeting rules below.

3. The executor selects pointer or clipboard capabilities from configuration. The browser handles movement, input and waiting locally.
4. Success and failure events link to `basisSnapshotId`, the hash, URLs before and after, capability versions and elapsed time.
   - The `policy.input` slot selects caution from structural signals. Its pure function in `src/capabilities/providers/InputPolicy.ts` uses brisk input for local pages (loopback, `*.test`, `about:` and `file:`) and human timing elsewhere. It adds a pause for sign-in, payment, authorization, unfinished challenges and profiles a site recently refused. Unknown public sites never get fast input. Override by origin with `browser.inputRules`, for example `standard_web` for a local test page.
   - Give the page time to react to a click before the next input in the same action (`src/browser/input/pageTurn.ts`). A timer may select the old text or an editor may open on the next frame. Immediate typing or pasting could hit the wrong state. `sendClick` remembers the page. Await `noteSending` before every input. Before sending or building an input session, let the focused document run a timer, a frame and another timer. Continue after 400 ms even on a busy page. This synchronization stays on with `pacing.off`. Click-only actions pay no extra wait.
   - Wait once after input (`src/browser/actions/settle.ts`). The DOM must be quiet and `settleMs` must have passed since input. Extend the wait only for requests the input triggered. See section 1.1 for a late document. Listen for file choosers throughout settling and subsequent reads. Catch late choosers for another 5 seconds, the browser's click activation window. Save the chooser on the tab and return `fileChooserOpen` on the next reply. A targetless `upload` can use it (`src/browser/media/Uploads.ts`). Cancel native `showSaveFilePicker` and `showOpenFilePicker` windows that automation cannot fill. Report this in `fileWindow` so no window blocks browser shutdown.
   - A link that only a program could open (`mailto:`, `intent:`) is reported as `appLink` and starts nothing for an agent. The window of the desktop app learns from `src/core/appAddress.ts` that a press is an agent's. Chrome and Edge are kept from their own question by `src/browser/session/appLinks.ts`. See [input-port.md](input-port.md#links-that-need-an-app).
   - Files a page saves appear in downloads (`src/browser/session/PageDownloads.ts`). In system browsers Playwright receives the files. A download announcement before Playwright knows the iframe can lose a file. The CDP proxy holds the announcement until after `Page.downloadWillBegin` (`src/browser/engine/downloadOrder.ts`). In desktop windows the shell receives `will-download` (`src/app/tabDownloads.ts`) and uses the same storage and records. When someone is viewing that tab, a notice appears in a corner (`src/app/savedFiles.ts`). The console uses `src/http/downloadsApi.ts`. Both console and tools rely on `PageDownloads` alone to decide who sees each file.
   - Keep layers opened by an action visible between calls (`src/browser/idle/openedLayers.ts`). Menus often close on pointer movement or loss of focus. At the next observation, count a floating layer as newly opened if all its visible elements appeared after the action. Suppress idle movement until that observation and while the layer remains. A full-page screenshot would emit `resize`, so capture only the viewport in this case and explain in `note`.
5. Run challenge detection after the page settles. Return challenge jobs asynchronously so MCP calls can finish while a person helps.

## 3. Capability provider SDK

> **2026-12-27 · 0.40.2** — This original interface is a subset. `src/core/options.ts` also defines `discriminator`, `policy`, `notification` and `storage` kinds and an optional `close()`. The current 15 slots are in `src/capabilities/slots.ts`. A path model receives limited inputs, but local plugin code can access the filesystem. Install only trusted plugins.

```ts
interface CapabilityProvider<I, O> {
  manifest: {
    id: string;
    version: string;
    kind: 'perception' | 'action' | 'challenge' | 'security' | 'recovery' | 'audit';
    runtime: 'node' | 'python' | 'external-process';
    dataEgress: 'local-only' | 'remote';
    description: string;
  };
  invoke(input: I): Promise<O>;
  health?(): Promise<{ ok: boolean; detail?: string }>;
}
```

Providers produce structured results. `CapabilityRegistry` registers and routes calls. The policy layer controls permission to execute, resource budgets and fallback behavior. Choose implementations with `capabilities.pointer`, `capabilities.challengeOcr` and `capabilities.clipboard`. The default clipboard is `action.clipboard.virtual`. Change it in the console and save the selection in `settingsFile`.

Built-in providers include the following.

- `action.pointer.bezier` offers configurable paths and timing.
- `action.clipboard.virtual` keeps the default clipboard inside the session and leaves the system clipboard alone.
- `action.clipboard.system` provides explicit access to the system clipboard for tasks that span applications.
- `challenge.ocr.ddddocr` runs locally in a separate persistent Python process with input size and time limits. It loads models on demand and reuses them to avoid repeated cold starts. In addition to reading one image (`classification`), `vision(op)` supports `classify_frames` (combine frames before reading), `reveal` (compare images before and after a press to isolate a puzzle piece and gap), `slide_match` (a conventional slider with a separate piece image: the caller says where the piece lies, and the answer is the box that the piece would cover) and `click_plan` (ordered clicks). Prompts may be DOM text, a static image or a carousel. `detection` finds candidates for individual recognition and image search fills gaps. OpenCV and the detection model load only on slider or click challenges, in the background while the pointer moves to the widget.

### Implemented slots and plugins

The original automation slots are `pointer` (mouse paths), `ocr` (challenge recognition) and `clipboard`. `src/capabilities/slots.ts` infers membership from the provider's interface. Plugins need no extra registration flag.

- Register JS modules in `capabilities.plugins`. Export a path model, a complete CapabilityProvider, an array or a factory. Alternatively, specify an external `command`. Exchange one JSON object per line on stdin and stdout, match replies by `id` and enforce a timeout.
- A path model returns only points with time intervals. Executors deliver the input. Mouse and keyboard, touch and human takeover each have an [input port](input-port.md). The model interface gives no page, cookies or filesystem handle. Validate point counts, coordinates and intervals. If the model fails, complete the action with the built-in Bézier path.
- OCR plugins follow the ddddocr worker contract. They receive a cropped challenge image and return text for local entry only. JS providers implementing `vision(op, payload)` can also handle sliders, ordered clicks and multiple frames. Text-only providers pass those cases to AI.
- Switch at runtime in the sidebar or with `POST /api/settings {"slots": {...}}`. Persist the choice in `settingsFile` and audit the switch as `settings.pointer`, `settings.ocr` or `settings.clipboard`.

See [plugin instructions](plugins.md).

## 4. Challenge state machine

> **2026-12-27 · 0.40.2** — `src/challenge/ChallengeBroker.ts` assigns job IDs and also recognizes `interstitial`. These jobs stay at `detected` for passive observation. Use `wait {challenge:"passed"}` and check the task result.

```text
detected
  ├─ text_image (still or animated) ─┐
  ├─ slider (hold, reveal, drag) ────┼─> ocr_running
  ├─ click_sequence (ordered clicks) ┘     ├─ challenge gone -> resolved_unverified
  │                                        └─ failed/remain -> ai_recovery_required
  └─ interactive -------------------------> ai_recovery_required
                           ├─ AI resolved -> resolved_unverified
                           ├─ retry within budget -> ai_recovery_required
                           └─ budget exhausted -> human_required
                                                    └─ human_takeover
                                                         └─ origin revalidated -> resolved_unverified
```

- By default each challenge gets one OCR attempt and two AI attempts. Change these limits in configuration.
- OCR answers are for local entry only. Audit only their length.
- `resolved_unverified` ends the challenge phase. The task outcome still needs verification.
- Human takeover blocks automated reads and actions. A change of origin invalidates the checkpoint.
- The full design also calls for challenge instance IDs, page generations, account binding, idempotency keys and authoritative verification of task results.

### 4.1 When detection runs

Verification may appear after the page settles. A site can return an ordinary page and later run a script that changes the title to a Baidu security check and inserts a slider without changing the URL. Detection runs at two levels.

| When | Check |
|---|---|
| After `navigate` and after `act` settles | Run full detection (`ChallengeBroker.onSettled`) as before. Also reassess open jobs as described in section 4.2. |
| Before `read`, `snapshot` or the action in `act` | `recheck` runs a small evaluation for title, body length, signal words, CAPTCHA fields, widgets and iframe count. `probeKey` combines address, title, signals, iframe count and body length in 64-character bands. Run full detection if the key changed and there is challenge evidence, a frame in sight or an open job. An unchanged page normally costs one small evaluation, and one more for each frame in sight. |

- A title can itself name a challenge. Removing the signal words may leave only a site name, as in security checks on Baidu or Douban, or nothing, as in “Security check”.
- Words say what to look for, and only something to work or to look at is a check (#437). `src/challenge/checkParts.js` finds its parts by what they do, in the document and in open shadow roots: a grip at the start of a track that runs along a picture, a picture with boxes or a field for what it shows, a box to tick, pictures to choose from, a picture to click in an order. Words confirm (`src/challenge/words.ts`, by language). A form stays a form whatever its page mentions, so a heading “Security check” or a note about a CAPTCHA over a one-time code opens no job, and a widget beside the form does.
- To limit false positives, the page script identifies locally supported text images, sliders and ordered clicks directly. Other cases require evidence that the page itself is a challenge (`challengePage`). Signals include keywords on a short page (up to 1,000 body characters) with nothing else to fill in, a visible widget (containers such as captcha, geetest, yidun, nc_, vcode or slide-verify), a challenge title with up to 5,000 body characters, or a known verification frame such as reCAPTCHA, hCaptcha or Turnstile. A long article or help page mentioning a CAPTCHA no longer registers.
- Evidence must be visible and actionable (`src/challenge/surface.ts`). Exclude anything unreachable even by scrolling, such as collapsed `<details>`, forms above or left of the page and content cut off by `clip` or `clip-path`. A CAPTCHA image needs a field in the same form or within three rows. Ignore square icons and incidental letters in `data:` URLs. An unnamed canvas must be roughly field height. Exclude charts and signature pads. Containers named for a CAPTCHA need an image or an actionable element. A disclaimer alone is insufficient. Judge known frames by their content and ignore background badges. Ignore CAPTCHA keywords in links to other pages. Before a local attempt, check the element again by the same rules. If gone, stop immediately instead of waiting 30 seconds. See `tests/challenge_lookalikes.test.ts`.
- A page that lets the visitor wait is known by its title or heading, in the languages of `words.ts`, if there is nothing to fill in and it is nearly empty or says that it checks the visitor. A ticket that is being printed is no check.
- Every frame in sight is asked, up to 12 and those of known makers first, whatever the page around it says (`src/challenge/widgetDetector.ts`). Beside other content a frame has to show a check or ask for one plainly; in a nearly empty page (up to 200 characters) its words count as those of the page. A provider URL alone is insufficient. Where the page only says it and a frame holds the form, there is no check.
- The first look at a page has to find out which frames are in sight, and that takes several messages for each. After that it holds until the page reports others in sight or a frame comes or goes, and frames whose counts are as they were when nothing was found in them are not read again. A frame has 1.5 seconds for its first answer; one that stayed silent has 0.3 seconds from then on, so it holds up one look and not every one. `tests/issue_437_regression.test.ts` holds this.

- Always skip the local console at `server.host:port`.
- When the detector finds a job, `read` and `snapshot` include `challenge: {id, kind, status, origin, detail, updatedAt, next}`. Return it on every call while open and once on the check that closes it. Follow `next`. Keep the verification page out of task data.
- A page can first register as `interactive` when only the title is ready. If a later check identifies a slider, ordered clicks or a text image, record `challenge.reclassified` and make one local attempt within budget.
- `interactive` means the widget has yet to be identified. A widget drawn later inside an iframe leaves the top document unchanged. On each recheck of such an open job, compare rendered frame content too. `src/challenge/renderState.ts` counts elements, visible boxes and text length. A change triggers full detection. If a frame missed its timeout, check again next time. When a person is needed, update the type without attempting automation.

### 4.2 How open jobs follow the page

Reassess jobs in `detected` or `ai_recovery_required` whenever another `navigate` or `act` settles or a lightweight check finds a change. The same rules apply to `human_required`, although automatic calls are already refused in that state.

- If the signals disappear, set `resolved_unverified`. The detail begins “The challenge signals are no longer on the page …”. Verify the task result separately.
- If signals remain, keep the job, update `updatedAt` and `checkpointUrl` and log `challenge.still_present`.
- If the tab leaves the job's origin, mark the old job `resolved_unverified`. Name the new origin in the detail. Check the new page as usual so the old job cannot block the new site.
- If the page is temporarily unreadable during a document change, leave the job alone.

Skip reassessment during `human_takeover` and `ocr_running` while a person or a local attempt is working.

### 4.3 Interactive recovery and empty documents

The calling AI handles `interactive` jobs and failed local attempts. The expected loop is shown below.

```text
navigate / read / snapshot returns challenge (status = ai_recovery_required)
  └─ Observe with snapshot, plus read or screenshot if needed
       └─ act on the widget by clicking, dragging (kind: drag) or typing. Frame refs work too.
            ├─ act automatically reassesses the job. Signals gone -> resolved_unverified, stop
            ├─ Still present -> observe and act again. Confirmed solved -> challenge {action: "ai_resolved", id}
            └─ Unable to solve -> challenge {action: "ai_failed", id}
                 ├─ Budget left -> ai_recovery_required (retry)
                 └─ Budget spent -> human_required (reads and actions blocked until a person helps)
```

Visible child iframes are part of the page. Each must be at least 40 × 40, visible in its own document and every parent document and within the page. `snapshot`, `read` and `grep` always include up to ten such frames. Hidden or zero-sized risk checks do not qualify. Frame numbers count all child frames, as in `act {frame}`. A `note` identifies frames that exceeded the count or failed to answer within one second. The others can proceed. What such a frame holds is not known: a check for `noText` does not pass, a difference does not call its lines removed, and its refs stay. `outcome` includes frame text for `empty` and `media_only`. Sign-in walls and removed listings still depend on the main document alone. See `src/browser/perception/shownFrames.ts`.

A site can clear the main document after detection and put verification in an iframe, leaving `title=""` and no body text.

- **`read`** reads frame bodies, even hidden ones, when the main document has no text. Each section starts with `[frame N: URL]`. The reply adds `frames` (number, URL, name and body length) and a `note`. If there are no frames or none have text, the note reports an empty page and suggests `wait {"ms": 1000}` followed by another read, or `reload`.
- **`snapshot`** includes interactive elements even from hidden frames if the main document has no controls or a challenge job is open. Entries appear under `Frame N: URL`. Refs share one numbering scheme with the main document. `refs[ref].frame` identifies the frame. Pass the ref straight to `act`. Removing the iframe makes its refs `STALE_REF` (removed).
- Both include a `challenge` summary. If the challenge is absent from both the document and its frames, for example when painted on canvas, inspect a `screenshot` or use `challenge {action: "ai_failed"}` to move toward human help.

### Targets, pointer positions and scrolling

- A `text` query without `selector` considers the innermost element that actually holds the text, regardless of tag. Ignore outer wrappers. Inside a button, link or control role, target that control. A `label` represents its input. Prefer a control over a heading or table cell with the same text. Independent matches with the same name still return `AMBIGUOUS_TARGET`. The executor and safety check share `src/browser/perception/targetPool.ts`.
- Every name in a snapshot can locate its element. Names may depend on icons, images, nearby text or click listeners that a text search cannot see. Each capture leaves a function, `registry.look`, in the ref world to repeat the same inspection without holding any elements. If ordinary lookup fails or finds repeated text, recompute names on the current page and compare. Return `TARGET_NOT_FOUND` only when both lookups fail.
- If a name matches something on show and something folded away, such as the menu for small screens, the one on show is meant.
- `click` and `hover` default to within 16 px of the target center and verify a hit. `offset {x, y}` (alias `position`) specifies an exact point from the top left of the target. `at {x, y}` specifies a viewport point without a target. For either exact form, assess the element at the point and check again before moving. Inside an iframe that assessment is unavailable. The call returns `USAGE`. Use a ref from inside the frame.
- Never click what lies over the target in its place. Try the free part of the target, then bring it to the middle of the window. If it is still covered, return `TARGET_DRIFT` with `reason: "occluded"` and name the cover. A link spread over a card counts as its text, a transparent field as the look it lies on (`TAKES_SOURCE` in `src/browser/perception/hitTest.ts`). When the pointer arrives, look again and follow a target that has moved, at most four times. Refs, queries, frames, options and upload buttons share this rule.
- Keys, text and pastes go to the named element or nowhere. Refuse a read-only, disabled or unfocusable one before typing. Accept the field that gains focus from the click. Enter a text again only if the field kept its beginning and end and lost letters or digits between them. An empty field may have sent its text, made a tag of it or passed it to an editor that draws it elsewhere.
- `select` compares the whole name first, then a single text in the option, whole words and the beginning of a word. Several options at the same step return `AMBIGUOUS_TARGET`. Use only the list that belongs to the control, in its own frame. If the list renders only visible rows, go through all of it before accepting part of a name. `outcomeNote` names the chosen option when the call used another name.
- `click` with `button: "right"` opens the page's context menu. The default is `left`. Use a ref, query or viewport coordinates, including in `batch`. The usual safety check runs. Dry runs, ledger entries and confirmations specify right-click. Inspect the menu with `snapshot`. Choosing an item is a separate click with its own assessment. Providers that have not declared the button return `UNSUPPORTED` without substituting a left click. The desktop suppresses its native user menu during an agent's right-click.
- `scroll` uses signed pixel distances with `dx` or `dy`, otherwise `direction` and `amount`. A ref or query scrolls the element, a scrollable area inside it or its containing scroller. `scrolled` gives actual pixels moved. At the end it returns zero and leaves the page behind it still. Without a target, the wheel acts at the pointer. `scrolled` combines movement of the local container (including inside shadow roots and iframes) and the page. Loop detection counts nonzero movement as progress and compares final container positions for back-and-forth scrolling.
- Unknown arguments to `act`, `batch` steps or script saving return `USAGE` without execution. Previously saved scripts still run and list unused fields in `ignoredFields`.

### Replies and deadlines

- Use `read {each, fields}` for field extraction without writing an `evaluate` script. Pure functions in `perception/extractSpec.ts` handle the request, layout signature and deduplication. `extractScript.ts` reads once in the isolated ref world. `Extraction.ts` handles scrolling, stopping conditions and `LAYOUT_CHANGED`. Scrolling goes through `act` under the same safety mode and ledger rules.
- Use `read {whole: true}` with or without `fields` for long lists that render only visible rows, online documents, two-axis virtual grids and feeds. `walkThrough.ts` locates the container, advances one screen at a time and restores the initial position. The page scripts in `scrollScripts.ts` return each line's text and position in reading order. They change only scroll position. The pure function in `weave.ts` joins successive screens by text and position. Elements can be reused, so element identity would lose repeated rows. `bands.ts` chooses where to scroll, checks rendering and joins horizontal screens into rows. Stop when content is still and no requests are pending. There is no fixed step count. This uses direct scrolling without wheel events. Local content advances at rendering speed. If a step requests server data, wait according to `pacing` before the next step. Recheck `writeGuard` before each step so movement stops on takeover.
- `read {as}` saves a named extraction in a site package. `src/ecosystem/plaza/extractions.ts` stores one `own.<host>` package per site with selectors only, excluding values.
- The rule table in `perception/scriptClass.ts` assigns `evaluate` its `scriptClass` from Web platform APIs used by the script. This is for statistics only. It never determines safety.
- `src/mcp/replyBudget.ts` sets reply sizes centrally. The default for `core` and `extended` is 24,000 characters. `full` is unlimited. Rank snapshots before truncating (`perception/snapshotView.ts`). Shorten the longest list or text in other replies. Describe omissions in `leftOut` and fetch the next part using `rest`. New tools should leave truncation to this layer and never drop data silently.

  > **2026-12-27 · 0.40.2** — Connections can override the budget. Per-call `detail: "brief"` caps it at 6,000 characters and `detail: "full"` removes the cap. Continue page text with `nextOffset`.

- With `changes: false`, `act` and `batch` skip recapture and ref assignment for the change report. The reply omits `changes`. Default a connection to this behavior with `?changes=off` on the MCP URL or `X-Waymark-Changes: off`. Override on individual calls. Loop detection still compares a read-only hash of control state, including names, values, checked and expanded states. Values stay on the page.
- `act`, `batch`, `wait` and `navigate` accept either `deadlineMs` (milliseconds from now) or `deadlineAt` (milliseconds since 1970). Limit every wait and Playwright operation to the smaller of the runtime limit and the time left. Send no more input after expiry.
- Expiry returns `TIMEOUT` and `deadline: true`. `dispatched` reports `none` for no input, `part` for partial input (`clicks` and `fieldsDone` give completed counts), `all` when only subsequent observation was cut short or `unknown` for input still awaiting acknowledgment. `batch` returns individual results and stops at the expired step even with `stopOnFailure: false`.
- An act that fails for another reason after sending part of its input reports `dispatched`, `clicks` and `fieldsDone` as well. Without `dispatched`, nothing was sent.
- If `navigate` expires before the address commits, stop loading, return `committed: false` and exclude the attempt from exit health. After commit while still loading, return `committed: true`. See `src/core/deadline.ts` and `src/browser/session/dispatchLog.ts`.

### Dragging

- `act {"kind": "drag"}` accepts three forms. Use `ref` and another ref in `to`, a `ref` with pixel offsets `dx` and `dy` (for example `{"kind": "drag", "ref": "e7", "dx": 182}` for a slider), or two viewport points `from` and `to`. Points use CSS pixels from the top left, matching a scale-1 screenshot. They work for canvas-only widgets without refs. Frame refs work too. Convert all element positions to page viewport coordinates.
- Reuse `HumanDrag` from local slider handling. The selected pointer provider moves to the start. Press, pause briefly, drag with easing, slight overshoot, correction and a little lateral variation, pause and release. Apply pacing and count the path in the dashboard. Record `drag` and both endpoints as refs, points or offsets in the ledger.
- Scroll the start into view. Scrolling while pressed is unavailable. If either endpoint is outside the viewport, return `USAGE` before pressing.
- For challenges in iframes, repeat widget recognition inside the frame. Look for a drag prompt and handle, text image or ordered clicks. Treat a provider frame (for example a URL containing captcha) as the challenge area so the handle needs no nearby verification label. For a recognized slider, locate the handle and background in the frame and use page coordinates for screenshots and mouse input. Even an unnamed div can appear in `snapshot` as `slider "(challenge slider handle)"` and accept `act drag`.
- The newer Tencent Captcha template `captcha.gtimg.com/.../drag_ele.*.html` has a Hunyuan-generated background and two triangular gaps. It registers as a slider but skips local gap matching and goes directly to `ai_recovery_required`. The `detail` suggests `act drag` or `human_start`.

### Page dialogs

`src/browser/dialogs/DialogBroker.ts` handles `alert`, `confirm`, `prompt` and leave-page confirmation (`beforeunload`) across engines. The desktop no longer opens native message boxes for them.

| Tab | Response |
|---|---|
| Agent tab, background tab or tab under active agent control | Use `UNATTENDED_ANSWER` immediately. Accept alerts, dismiss confirmations and prompts, and allow departure on `beforeunload`. Keep a user's background tab on its page if it has unsaved content. |
| User's foreground tab, including after takeover | Show Waymark's own dialog above the tab and send the user's answer to the page. On switching away, apply the preceding rule. |

- An action handles its own dialogs. `act` and individual `batch` steps accept `onDialog: "accept" | "dismiss"` with `promptText` for prompts. `dialogsHandled` lists the answers. Without instructions, apply the table and end the action with `UNEXPECTED_DIALOG`. Report type, text and answer of each dialog, since a question often follows a message. The page remains usable. A dialog met by an action that fails for another reason appears in the next result. This rule excludes `beforeunload`.
- For other dialogs, the next agent call on the tab returns `dialogs`. Include the latest five with `type`, `message` (up to 200 characters), `answer` (`accepted`, `dismissed` or `closed`), `by` (`policy` or `user`) and time. Count older ones in `dialogsDropped`. Report each only once.
- While a person is answering, agent calls on that tab return `HUMAN_TAKEOVER` and leave the choice to the person.
- Log one `page.dialog` per dialog with its origin. For text the user enters in a prompt, record only length. Above 60 dialogs per minute from the same site in one tab, slow down responses and combine the rest in one record with a `repeated` count. The user can opt to hide further dialogs.
- Send replies only through DevTools. `src/app/pageDialogs.ts` intercepts Electron's internal `-run-dialog` event just to hold the request and draw the dialog. Rerun `npm run test:page-dialogs` when upgrading Electron.
- Electron requires an immediate answer to `beforeunload`. After consent, an address typed in the address bar opens automatically. For a link on the page, click again. Electron does not support `window.prompt()`. The page receives an exception immediately.

### Rendering background tabs

Frames from a hidden desktop tab never reach the screen compositor. After several such frames Chromium requests roughly one per second. `backgroundThrottling: false` keeps timers running and `visibilityState` set to `visible` but cannot fix this. With anything moving, such as a spinner, loading placeholder or carousel, `requestAnimationFrame`, `IntersectionObserver`, `ResizeObserver` and lists built with them can slow by a factor of tens.

- When an agent opens, navigates, reads, acts on or waits on a tab, `src/browser/session/BackgroundPainting.ts` starts a 16-pixel stream at about ten frames per second (`Page.startScreencast`). It discards the images immediately. Captured frames count as drawn, restoring normal speed through cross-site navigation and in iframes.
- The tab stays hidden, unfocused and at its original size. The person's view stays unchanged. Stop 60 seconds after last use or immediately on tab close.
- A user's background tab without an agent needs no stream. The original implementation excluded external browsers and headless server mode. While one tab renders this way, other hidden tabs in the same window also regain normal speed.

> **2026-12-27 · 0.40.2** — Background painting now also covers external Chromium engines such as Chrome and Edge. The implementation checks for Chromium and CDP support and excludes local UI and system calls. It has no separate headless exclusion.

### Sleep and stalls

The lifecycle heartbeat runs every three seconds. A sleeping computer and one too busy with paging or another program to schedule Waymark can leave identical gaps. The gap alone cannot identify the cause.

- When the heartbeat is over five seconds late, call `HostPlatform.sleptSince`. Linux compares clocks that pause and continue during sleep. macOS reads `kern.waketime`. Windows looks up the most recent Kernel-Power sleep or wake event (42, 107, 506 or 507) in the system log. Recover only if the system confirms sleep and the gap exceeds 20 seconds. Without an answer assume the host stayed awake and restart no browsers.
- If the host stayed awake, log `system/stalled` with lost time, available memory and whether Waymark itself occupied the CPU. Park idle profiles immediately if memory is low.
- `src/browser/hygiene/HostStrain.ts` remembers recent stalls. Report timeouts, lost connections and busy engines attributable to a stall as `HOST_STARVED` so callers can distinguish a slow host from a page failure. `failedAs` retains the original code. Keep `mayHaveTakenEffect`, `outcome` and related fields. An expired caller-supplied `deadlineMs` still returns `TIMEOUT`.
- Calls arriving during recovery wait up to 15 seconds in `LifecycleController.operational`. If recovery is still incomplete, return `BROWSER_RESUMING`.

### Browser process exit

- Check the process every half second with `onStopped` in `src/browser/engine/ownedProcess.ts`. A disconnect can arrive much later. Windows waits for the last process thread to end before closing the connection. Observed delays were ten seconds and over a minute. Disconnect as soon as the process stops. Active calls immediately return `CONNECTION_LOST`. `mayHaveTakenEffect` indicates whether input went out (`src/browser/session/browserGone.ts`).
- A call waits up to 14.8 seconds, or until its own `deadlineMs`, then returns `BROWSER_DEGRADED` and `retryAfterMs`. Restart continues with the original launch timeout (`browser.hygiene.launchCdpTimeoutMs`) plus time to release old directories and reattach tabs. A call arriving during startup can join the wait.
- After a failed attempt, retry in 30 seconds. `retryAfterMs` gives the milliseconds remaining until then.

### Keeping browsers open during updates

This applies to Chrome, Edge and Chromium launched by Waymark, in server mode and in the desktop app. `src/browser/engine/handover/` handles the browser, `src/browser/session/Handover.ts` handles tab ownership, `src/http/handover.ts` handles tasks, help requests and MCP sessions, and `src/app/strip.ts` puts the tabs back into the window.

1. The old process starts a keeper (`keeper.ts`) with its own watchdog. If the keeper dies, the browser exits too. For a browser with a fingerprint identity, the keeper first pauses the whole browser (`pagePause.ts`).
2. The old process writes the handover record, releases its own watchdog and disconnects. Only the keeper watches the browser now. It closes the browser normally if no new process arrives before expiry.
3. The new process reads the record once and deletes it. It verifies PID and start time, debug port ownership, browser version, network and identity settings. It claims the browser with a single-use token. Any mismatch closes the browser normally and returns the tabs to suspended state.
4. The new process also pauses the pages and connects Playwright. On `yield`, the keeper releases time zone and language, which accept only one client at a time. Apply the identity, send `release`, apply it again and send `done`.

Pausing prevents pages from observing the identity change. When a DevTools client leaves, Chrome immediately restores the host time zone, language, platform and screen even if another client already applied identical settings. Tests confirmed this in Chrome 145 and 158. `Debugger.pause` stops existing pages. New documents stop at an initial `debugger` statement. New cross-site frames also run to that statement first. Chrome ignores a screen that a session has set before, so the new process clears it first while everything stands still. A phone has a viewport of its own, whose change reaches a page only once it runs again. Such a profile restarts. An already loading cross-site frame cannot be intercepted. The old process waits up to five seconds for it, then falls back to restart.

The window of the desktop app only shows a view of such a tab, so it plays no part in the steps above. The old window writes the numbers of its tabs from left to right into the instance record, with the path of those that show a page of Waymark itself and a mark on the one in front. The new window makes the views last, when the browsers are taken over and the server answers. Nothing in the window can cost a tab. Tabs of its own engine end with the process and come back unloaded, in their place.

Records carry a version. Each release reads all versions up to its own. A server writes version 1. The desktop app writes version 2, because up to 0.43 it would have taken a browser over without a place for its tabs. Such a release closes the browser cleanly and opens the tabs from the workspace. Even when a record is newer, the process can shut the browser down cleanly using `pid`, `started`, `port`, `keeperPort` and `token`. These five fields keep the same meaning across versions.

### Leasing a profile to another program

Programs such as Playwright can use a controlled DevTools connection. See [external programs](external-programs.md).

- `src/core/inputLease.ts` defines the lease. It records which task holds which inputs for a profile, when the lease expires and who can revoke it. A profile has one holder at a time. A lease ends exactly once with a reason.
- `src/core/cdpGovernance.ts` connects the proxy to policy. The proxy understands the protocol. The rules understand tabs, tasks and people.
- `src/browser/engine/governedClient.ts` implements one controlled connection. Its address contains a random token. It accepts one client and rejects web pages (requests with `Origin`) and single-page addresses that bypass policy. Check commands in arrival order per tab. While a person holds the tab, forward only frame structure events and automatically release requests intercepted by the external program.
- `src/browser/session/leaseRules.ts` classifies commands by effect. Treat unlisted commands as scripts. `LeasedProfile.ts` applies the same `assertAllowed`, `writeGuard`, `privilegedHook` and upload allowlist checks as for an agent and writes the ledger. `CdpLeases.ts` starts and ends leases.

Each lease has its own port and a second `StealthCdpProxy` without Persona. Chrome ties screen and similar settings to the session that applied them. A later session cannot set them again or capture screenshots itself. Route screenshots to the main connection. Playwright treats rejected element operations as page changes and retries until timeout. After the second retry, return the reason with the next script.

## 5. Provenance

Each action records an event ID, increasing sequence number, time, session, page, action, redacted target, snapshot ID and SHA-256, URLs and titles before and after, capability manifests, duration, status and error. Store snapshots separately from events to avoid repeating their text.

The audit trail should tell you which agent acted when, what page evidence it had, which capability it used on which element and what happened. Keep passwords, cookies, one-time codes and full browsing histories out of it.

## 6. Extending capabilities and checking changes

- Check `src/capabilities/slots.ts` for slots and interface requirements. When adding a provider, see the [plugin guide](plugins.md) and [examples](../examples/plugins/).
- `src/ecosystem/PluginRuntime.ts` runs workflow plugins. Distinguish read-only tasks from writes. Test profile isolation, write limits and behavior after stopping.
- Before submitting, run `npm run lint:arch` for module dependencies and `npm run lint:size` for file and function sizes.
