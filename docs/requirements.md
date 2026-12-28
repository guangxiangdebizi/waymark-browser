# Original requirements

[简体中文](requirements.zh-CN.md)

> This early design records the goals and constraints at the time. See the [user guide](../README.md) for 0.40.2 features, installation and tools.
>
> **2026-12-27 · 0.40.2** — The Electron desktop app now ships. The proposed password import wizard is still unavailable. New automatic profiles try Chrome, Edge and Chromium before Electron. Waymark has no equivalent of neo's `run` tool. See [migration options](neo-compatibility.md).

## 0. The finished product

Deliver a standalone desktop browser with native windows, tabs, address bar, settings, downloads and updates. Include an agent runtime, profiles, a password manager, built-in handoff for challenges and an audit trail. At this stage, stock Chrome serves only to test the execution engine. A native wizard should import existing passwords and sign-in state. Keep secrets out of the model and ordinary audit records. See the [desktop design](desktop-app.md).

## 1. Product goal

The browser executes steps on the web, handles recovery, enforces safety rules and keeps evidence for the AI. The model plans the task and decides what to do. It should never have to generate pointer paths, waits, clipboard operations or challenge retries over and over. Ask a person for help only when automation cannot finish reliably.

## 2. P0 — A working task from start to finish

| Capability | Requirement | Status at the time |
|---|---|---|
| Real browser | Separate Chromium profile, visible window, tabs and navigation | Implemented |
| Semantic snapshots | References for interactive elements, page title and URL, detection of stale references | Basic version |
| Semantic actions | Click, fill, paste, press keys, scroll and hover | Implemented |
| Local execution | Plan pointer paths and delays, scroll elements into view and wait for the page to settle after an action. Leave the system pointer alone. | Basic version |
| Isolated input state | Virtual clipboard per session by default, optional system clipboard. Save and audit the choice. | Implemented |
| Capability registry | ID, version, kind, runtime, data egress and health check interface | Registration and listing |
| OCR | Local `ddddocr`, one automatic attempt per challenge. Keep answers out of model context. | General text images |
| AI recovery | Give the AI its own attempt budget if OCR fails or cannot handle a challenge | States and interface |
| Human takeover | Pause automated reads and writes after the AI fails. Resume when the person finishes on the same page. | Basic version |
| Checkpoint | Bind it to the page, origin, challenge and last successful action | Basic version |
| Action ledger | Record the source snapshot, action, capability versions, result and errors | Implemented |
| Local audit page | Timeline, event details, snapshot evidence and a takeover button for challenges | Implemented |
| Untrusted content | Keep page results separate from instructions and mark them consistently as untrusted | Basic version |
| End-to-end verification | Exercise real Chrome, MCP and pages without mocks | Implemented |

## 3. P1 — Daily workflows previously handled by neo

1. **Understand pages.** Capture the full accessibility (AX) tree, references across iframes and backend node IDs. Detect visibility and obstruction. Locate regions in screenshots.
2. **Support neo `run`.** Provide an isolated JavaScript runtime, a `browser`/`page` SDK, work units limited to 30 seconds and reusable helpers.
3. **Track sessions and tabs.** Record ownership by agent, session and tab. Support tab groups, reconnection and URL recovery.
4. **Handle files.** Support uploads, downloads and PDF export. Enforce type and size rules, detect malicious files and check outgoing files.
5. **Handle images.** Capture full pages and regions. Locate targets visually, redact screenshots and retain them briefly.
6. **Handle pop-ups and dialogs.** Use a common event format for alerts, confirmations, prompts, new windows, permission requests and download prompts.
7. **Complete the clipboard.** Support copy, read, write and sensitive content detection. Disable automated access during takeover.
8. **Recover the browser.** Reconnect after crashes. Track page generations, persist the ledger and use idempotency keys to prevent duplicate effects.
9. **Isolate profiles.** Separate tasks or accounts. Define where a sign-in persists. Never copy the user's default personal profile.
10. **Configure and distribute.** Sign configuration, pin models, supply a software bill of materials (SBOM), support upgrades and rollback, and build a Windows installer.

## 4. Replaceable models and capabilities

### Perception

- Read text with OCR, detect icons and targets, locate slider gaps and interpret pages visually.
- Extract meaning from the DOM and AX tree, relocate elements and compare page states.
- Extract tables and structured content. Detect page language and region.

### Actions

- Allow custom models for pointer movement, typing, scrolling and touch.
- Support drag paths, file selection, clipboard copy and paste, rich text and input method composition.
- Check action results, handle obstructions and find the target again after a failure.

### Challenges and recovery

- Read text images with `ddddocr`.
- Provide dedicated adapters for sliders, ordered clicks, rotation and similar challenges. Route unregistered types straight to the AI.
- Provide AI recovery, task result verification and policies for resuming from checkpoints.
- Detect rate limits, account lockouts and signs of unusual traffic. Stop automatic attempts when detected.

### Security

- Detect indirect prompt injection, hidden text, off-screen elements and instructions embedded in images.
- Identify sensitive information and credentials, scan downloads, control uploads and audit data sent to remote models.
- Check the extension and model supply chain, hash dependencies, enforce resource budgets and isolate malicious images.

### Provenance and evaluation

- Keep snapshots, events, capability versions, configuration hashes and summaries of inputs and outputs.
- Replay actions and group failures. Measure model accuracy, AI and human takeover rates and mean recovery time.
- Maintain benchmark data and a holdout set, calibrate thresholds and run regression tests on model upgrades.

## 5. Security and privacy

- Treat the page DOM, AX tree, screenshots, OCR text and downloads as untrusted input. Never put them in the instruction channel.
- Models return structured capability results only. The policy layer decides whether to act. Models get no direct privileged browser access.
- Process locally by default. Remote capabilities must declare `dataEgress=remote` and pass a separate policy check.
- Isolate pointer, keyboard and clipboard state by default. Require explicit consent to use the system clipboard.
- By default, omit full screenshots, passwords, one-time codes, cookies, filled values and OCR answers from the audit trail.
- Block automatic screenshots, reads and actions during human takeover. On return, check the origin, page and task prerequisites again.
- Never replay a non-idempotent action automatically after challenge recovery.

## 6. Key measures

- Success and error rates for semantic actions.
- Challenge detection precision and recall, OCR success and incorrect submission rates.
- AI recovery success, human takeover rate and mean recovery time.
- Duplicate effects when resuming from a checkpoint. Target zero.
- One-to-one correspondence between audit events and actions. Target 100%.
- Migration success for common neo workflows and the reduction in model tokens per task.
