# Roadmap

[中文](ROADMAP.zh-CN.md) · [Contributing](CONTRIBUTING.md)

Waymark Browser is built in the open, and every item below is open to contributors. Each one says what problem it solves, where the code stands today, which files to start from, and what "done" means. Issues labelled [`good first issue`](https://github.com/guangxiangdebizi/waymark-browser/labels/good%20first%20issue) are scoped small; [`help wanted`](https://github.com/guangxiangdebizi/waymark-browser/labels/help%20wanted) marks the larger ones. To take one, comment on its issue so two people don't build the same thing; a draft PR early is welcome. English or Chinese, either is fine.

## Already done

These came out of the same design round and are implemented in the current source. Build on them rather than again. The 0.7.5 additions are prepared for release.

| What | Since | Where |
|---|---|---|
| `page` is optional: the session's current tab, plus `current`, `opened`, `active` and `url:` references; results say which tab was used (`pageFrom`) | 0.7.0 | `src/browser/PageRef.ts`, `BrowserRuntime.resolvePage` |
| Lenient arguments (`wait {ms}`, `navigate {url}`, `tabs open`, `fill` with an object) and `USAGE` errors that carry an example | 0.7.0 | `src/mcp/normalize.ts` |
| Error codes with what to do next (`PAGE_CLOSED` with who closed it and the last address, `PAGE_UNKNOWN`, `PAGE_REQUIRED`, `STALE_REF` with a reason, `PAUSED`, `CONNECTION_LOST`, …) and CLI exit codes per code | 0.7.0 | `src/errors.ts`, `cli/src/waymark_browser/client.py` |
| Session notices for tabs closed or crashed since the last call | 0.7.0 | `BrowserRuntime.takeNotices` |
| Windows CLI: UTF-8 on every console, `--ascii`, `key=value` / `@file` / stdin arguments for `waymark call` | 0.7.0 | `cli/src/waymark_browser/cli.py` |
| `auth_status`: signed in or not as each site answers, without cookie values; recipes for github.com, google.com, x.com and claude.ai verified | 0.7.0 | `src/browser/AuthProbe.ts`, `src/browser/authRecipes.ts` |
| Read in parts and by pattern (`read` `offset` / `grep`) | 0.6.1 | `BrowserRuntime.read` |
| Takeover card counts the controls a page declares, frames included | 0.7.4 | `src/browser/declaredControls.ts` |

## Now: help wanted

### Actions that carry their own expectation (`expect`)

- **Problem.** The most common round trip is "click, then snapshot or read to see whether it worked". Each costs the agent a model turn and a few thousand tokens.
- **Where it stands.** `act` returns `changes` (elements that appeared, disappeared or changed) and `wait` waits for one condition. Neither takes an expectation, and nothing reports a minimal context when a step does not reach the state the agent wanted.
- **Where to start.** A new `src/browser/Expect.ts` with one checker for `url`, `title`, `text`, `noText`, `selector`, a ref's state and `opened`, used by `act`, `navigate` and `wait`. Hook it into `BrowserRuntime.actMetered` after the page settles and before `changes()`; schemas in `src/mcp/server.ts`. A failed expectation is not an MCP error (the action did run, and retrying a submit is harmful); the CLI exits 3. Run DOM checks where page scripts cannot tamper with them (an isolated world or locators), and keep expected strings out of the ledger (length only, like `grep`).
- **Done when.** A local fixture page shows: a delayed "Added" passes with `waitedMs` reported; a missing size fails with the page's alert and the invalid field in a short `context`, without `isError`; a page that overrides `String.prototype.includes` cannot make a check pass; the ledger records which checks ran and their result but not the expected text.

### Several steps in one call (`batch`) and targets by description (`find`)

- **Problem.** "Open, wait, read, decide" is one model turn per step, and the agent does not know refs before the page exists, so it cannot script ahead.
- **Where it stands.** Not started. Insights already finds repeated step sequences (`repeated_sequence` in `src/insights/Insights.ts`).
- **Where to start.** `find` first: in `act`, `{ "find": { "role": "button", "name": "Search" } }` and `fill` fields keyed by label, resolved from one capture: exact match, else one case-insensitive substring match, else `AMBIGUOUS_TARGET` with up to five candidates. Then `batch`: new `src/browser/Batch.ts`, steps keyed by tool name, `expect`, `if`, `stop`, `as`, a step limit and a time budget, never a retry, a pause and challenge check before every step.
- **Done when.** A five-step fixture flow is one MCP call and the ledger shows one `mcp.call` and the step entries under one batch id; an ambiguous step stops with `failedAt` and no input after it; a pause during step 1 stops the rest with `PAUSED`; a challenge stops with its id.

### Incremental `snapshot` and `read`

- **Problem.** Insights counts repeat snapshots of pages that did not change; each one costs the full page again.
- **Where it stands.** `act` already reports changes against the previous snapshot. `snapshot` and `read` always return everything.
- **Where to start.** `BrowserRuntime.snapshot` / `capture` and `read`. Keep a baseline per session and tab in memory; `snapshot {since: "last"}` returns `unchanged` or added / removed / changed lines (full snapshot past a size limit); `read` returns a short `hash` and accepts `ifNoneMatch`. Reuse the diff that `act`'s `changes` uses.
- **Done when.** Two `snapshot {since: "last"}` in a row: the second is `unchanged`; one checkbox toggled: one changed line; two sessions keep separate baselines.

### Tabs and workspace restore

- **Problem.** After a restart every tab is gone and every page id an agent remembered is invalid.
- **Where it stands.** Session cookies survive a restart (`data/electron-profile/waymark-session-cookies.json`); tabs do not.
- **Where to start.** A workspace file next to the session-cookie copy, written on tab changes; restored lazily (placeholder tabs that load when a person or an agent first uses them), keeping page ids. Pages that showed a submission result, non-http pages and downloads are not reloaded and answer `PAGE_CLOSED` with `closedBy.kind: "restart"`. Files: `src/app/electron-main.ts`, `src/app/shellTabs.ts`, `BrowserRuntime.launch` / `register`.
- **Done when.** Three tabs (two opened by an agent) survive stop and start with the same ids and `openedBy`; reading one loads it and carries a `tab_restored` notice; a submission-result page is not requested again; a setting turns it off.

### Telling slider challenges apart inside nested frames (#18)

- **Problem.** Reported in #18: a drag slider inside nested frames is not classified as a slider challenge, so the local slider solver does not get its turn.
- **Where it stands.** Since 0.7.4 the takeover card counts the controls a page and its frames declare (for example `slider 1 · button 2`), for the person only. Detection does not use it.
- **Where to start.** `src/challenge/ChallengeBroker.ts` (detection and reclassification), `src/browser/declaredControls.ts`, `tests/declared_controls_e2e.ts`. A local fixture with a slider two frames deep is the first piece.
- **Done when.** The nested fixture is detected as `slider` and solved locally, existing challenge tests still pass, and pages that only mention a challenge stay unflagged.

### A public token benchmark

- **Problem.** Waymark is designed to keep agents' context small (text snapshots, local input and OCR, short refusals), but there is no measurement of input and output tokens against other browser MCP servers.
- **Where it stands.** No data yet. `benchmarks/agentshield` compares detectability against a published detector, `benchmarks/memory` measures memory. The insights dashboard estimates tokens per session and labels them estimates.
- **Where to start.** Design first, in an issue: a few fixed tasks on local fixture sites, the same model and prompt, token counts reported by the client, several runs each, everything needed to reproduce in `benchmarks/tokens/`.
- **Done when.** The harness runs from one command, the results table and raw logs are committed, and the method is documented next to them.

## Good first issues

### Quickstart for Linux

- **Problem.** The quickstarts cover Windows and macOS. Linux runs the same CLI (CI uses `xvfb-run`), but there is no walkthrough.
- **Where to start.** Copy `docs/quickstart/macos-codex.md` (and its `.zh-CN.md`) to `linux-claude-code` / `linux-codex`, run every command on a real Ubuntu desktop, and write what actually printed.
- **Done when.** Both files follow the four sections of the other paths, state how they were verified, and the quickstart index links them.

### Check macOS on a real Mac

- **Problem.** macOS support (0.7.3) is tested in CI, which has no person looking at the window.
- **Where to start.** On a Mac: are the traffic-light buttons centred in the tab strip; does a page covered by another window keep rendering; do ⌘ shortcuts, the Edit menu and `waymark demo` work. Report in an issue with screenshots; fix what you can in `src/app/macos.ts` and `src/app/shell/`.
- **Done when.** An issue lists each check with macOS version and chip, and any fix comes with a test or a note in `docs/desktop-app.md`.

### `auth_status` recipes: confirm the signed-in side

- **Problem.** Recipes for bilibili.com, xiaohongshu.com, douyin.com, zhihu.com and taobao.com are marked unverified and report lower confidence.
- **Where to start.** `src/browser/authRecipes.ts` and the checking steps in `docs/auth-status.md`. You need an account on the site; never paste cookie values or account names into an issue.
- **Done when.** The recipe answers `logged_in` and `logged_out` correctly against your signed-in and signed-out profiles, and is marked `verified: true` with the date.

### Plugin examples: a Python typing model, and an OCR engine

- **Problem.** `examples/plugins` has pointer, pacing, idle and ddddocr-beta examples, but no keyboard model in Python and no OCR engine other than ddddocr.
- **Where to start.** `docs/plugins.md` for the protocol, `examples/plugins/pointer_model.py` and `examples/plugins/ocr_solver.py` as templates. A typing-cadence model (key hold times and gaps from your own recordings), or an OCR plugin on PaddleOCR or Tesseract.
- **Done when.** The example runs from the settings snippet in its header, falls back cleanly when its dependency is missing, and `docs/plugins.md` links it.

### Interface and docs in more languages

- **Problem.** The interface has eight languages (English, Simplified Chinese, Japanese, Korean, Spanish, French, German, Portuguese); Traditional Chinese is missing, and the quickstarts exist only in English and Chinese.
- **Where to start.** `src/app/shell/translations.cjs` and `src/app/shell/i18n.cjs` (see `docs/localization.md`); `docs/quickstart/`.
- **Done when.** `npm test` and `npm run test:i18n` pass with the new language selectable, or the translated quickstarts are linked from the index.

## Later

- **Saved scripts and insights to script.** Save a `batch` as a named, declarative script (no JavaScript) and turn an insights `repeated_sequence` into a runnable draft, refs mapped back to role and name. Needs `batch` and `find`.
- **Hand-over polish.** Undo for closing a tab an agent was using, "hand this tab to the agent" from the tab menu, and a confirmation when an agent closes a tab it did not open.
- **Showing the agent's pointer.** A visible marker for where the agent is pointing. An approach is needed that costs little CPU while the agent is idle.
