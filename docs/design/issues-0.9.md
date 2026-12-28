# Waymark 0.9 issue acceptance checklist

[简体中文](issues-0.9.zh-CN.md)

> **2026-12-27 · 0.40.2** — The paths, symbols and results below refer to 0.9. Desktop settings now use `data/electron-settings.json` over shared settings. Idle tasks keep their tabs by default. A call's 14.8-second recovery budget is separate from the time allowed to restart the browser.

Use `Closes #25, closes #26, closes #27, closes #29, closes #30, closes #31, closes #32` in the PR. Leave out [#28](https://github.com/guangxiangdebizi/waymark-browser/pull/28), the 0.8.0 release PR.

| Issue and requirement | Result | Implementation and verification |
|---|---|---|
| #25.1 Return a session ID at initialization | Implemented | `src/server.ts:startServer` assigns an `Mcp-Session-Id` and a separate task for Streamable HTTP. `tests/backend_e2e.ts` checks independent MCP identities. |
| #25.2 Filter `tabs list mine:true` by session and show its name | Added the name | `src/browser/BrowserRuntime.ts:taskTabs` filters by task. `src/tasks/tabs.ts:describeTab` returns `sessionLabel`. `tests/backend_e2e.ts` covers two sessions with the same client name. |
| #25.3 Report cross-task write conflicts for `navigate` and `act` | Implemented, added regression coverage | `src/browser/BrowserRuntime.ts:writeGuard` returns `warnings`. With `forbidCrossTask` it refuses the write with `TAB_OWNED_BY_OTHER_TASK`. `tests/backend_e2e.ts` checks cross-task policy. |
| #25.4 Expose isolation without a session ID | Added `tabs` output | `src/server.ts:startServer` distinguishes stateful MCP, compatibility calls with per-connection identity and the explicitly shared stateless CLI. `src/mcp/server.ts:createMcpServer` returns `isolation` in `whoami` and `tabs list`. |
| #26.1 Separate pointer and visit budgets | Implemented | `src/browser/IdleController.ts:IDLE_ACTION_BUDGET_MS` allows 2 seconds for `move` and 10 for `visit`. `tests/idle_controller.test.ts` covers a pointer move cut short and a renderer that never answers. |
| #26.2 Record readiness, started steps and completed steps | Added | `src/browser/IdleController.ts:tick` records `pageReadyState`, started `steps`, the completed count `stepsDone`, `reachedIndex` (zero-based index of the last started step in the validated plan), `cutOff` and `cutReason`. `tests/idle_controller.test.ts` checks progress at cutoff. |
| #26.3 Distinguish leaving from restoration | Added | `src/browser/IdleController.ts:tick` records `leftPage` and `restored` separately. Use `not-needed` if the visit never left. Otherwise report the restoration result, including `closed` if the tab closed mid-visit. `tests/idle_controller.test.ts` covers staying, cutoff after leaving, closure and failed restoration. |
| #26.4 Skip pages still loading | Added | `src/browser/IdleController.ts:tick` starts a plan only at `document.readyState === 'complete'`. Otherwise it logs `idle.skip` at debug level. `tests/idle_controller.test.ts` checks that neither planning nor input runs. |
| #26.5 Exclude idle warnings from task success rates | Implemented, added regression coverage | `src/insights/Insights.ts:isAction` counts only `success` and `failure` for actions on the task allowlist. `idleRan` excludes debug skips and cutoff diagnostics to avoid double counting. `tests/idle_insights.test.ts` checks both measures. |
| #27.1 Identify the mode at startup | Implemented | `package.json:scripts.start` and `src/index.ts` explain that the Chromium server has no desktop window and suggest `npm run app`. |
| #27.2 Make `npm start` launch the desktop app | Kept the entry point | `npm run app` and `npm run server` already select the mode explicitly. The compatibility command preserves existing scripts. |
| #27.3 Compare the modes in the docs | Added | Both language editions of the [quickstart](../quickstart/README.md#desktop-app-and-chromium-server) list the differences. |
| #27.4 Reject `challenge human_start` explicitly in server mode | Added | `src/mcp/server.ts:createMcpServer` returns `HUMAN_TAKEOVER` and desktop launch instructions without reading or changing the challenge job. `tests/challenge_server_mode.test.ts` checks MCP replies in both modes. |
| #29.1 Share capability switches | Implemented | `src/config.ts:loadConfig` loads `default.json`, mode settings, `config/local.json` and `settingsFile` in order. Both modes default to `data/settings.json`. `tests/backend_tasks.test.ts` checks configuration merging. |
| #29.2 Report a missing runtime settings file | Added | `src/config.ts:loadConfig` reports the actual missing path in startup diagnostics. Users can create the file manually. Startup leaves it alone. `tests/backend_tasks.test.ts` checks configuration provenance. |
| #29.3 Name the real configuration files in `evaluate` errors | Added | `src/browser/BrowserRuntime.ts:evaluate` identifies the actual local override and runtime settings files. Restart to apply changes. `tests/backend_e2e.ts` checks paths when disabled. |
| #30.1 Bound disconnect recovery and return promptly | Implemented | `src/browser/Recovery.ts:recover` has 14.8 seconds in total. On failure `src/browser/BrowserRuntime.ts:recoverBrowser` returns `BROWSER_DEGRADED` and schedules a background reconnect. `tests/backend_e2e.ts` disconnects real Chromium. |
| #30.2 Close in bulk or clean up automatically | Implemented | `src/browser/BrowserRuntime.ts:tabs` and `tidyTask` filter bulk closes by task, error and idle time and clean up after a task ends. CLI users can run `waymark tabs close --task mine`. |
| #30.3 Show degradation in `tabs list` without restarting recovery | Implemented, added CLI display | `src/browser/BrowserRuntime.ts:taskTabs` returns `degraded` and cached data. Retry in the background every 30 seconds. `tests/backend_e2e.ts` checks scheduled recovery. `cli/tests/test_cli.py:test_task_tabs_show_degraded_and_failed_tabs` checks the indicator with a nonempty cache. |
| #31.1 Return structured verification state from `read` | Implemented, added regression coverage | `src/browser/BrowserRuntime.ts:read` and `src/challenge/ChallengeBroker.ts:challengeSummary` return `challenge.kind: interstitial`, status, job ID and suggested action. `tests/backend_e2e.ts` uses a local verification page. |
| #31.2 Support `wait {challenge:"passed"}` | Implemented | `src/challenge/ChallengeBroker.ts:waitPassed` observes signals passively and returns `matched`. `tests/backend_e2e.ts` checks passive detection and waits for a local user to clear the page. |
| #31.3 Signal the need for a person | Implemented | `src/challenge/ChallengeBroker.ts:challengeSummary` suggests `request_human_help`. If the verification page remains after waiting, the job can enter `human_required`. `tests/backend_e2e.ts` checks local timeout and state. |
| #32.1 Clean up failed `tabs open` by default | Implemented | `src/browser/BrowserRuntime.ts:tabs` returns `closed:true`. Pass `keepOnError:true` to retain the tab. `tests/backend_e2e.ts` checks cleanup after a failed open. |
| #32.2 Mark failed pages in `tabs list` | Implemented, added CLI marker | `src/browser/BrowserRuntime.ts` marks `NAVIGATION_FAILED`. `src/tasks/tabs.ts:describeTab` returns `error`. `cli/tests/test_cli.py:test_task_tabs_show_degraded_and_failed_tabs` checks plain text and JSON. |
| #32.3 Close by failure status or exclude a page | Implemented | `src/tasks/tabs.ts:matchesCloseFilter` checks `filter.error`. `src/browser/BrowserRuntime.ts:tabs` takes `exceptPage`. `tests/backend_e2e.ts` checks filtered bulk close. CLI users can run `waymark tabs close --task mine --errors --except-page ID`. |
| #32.4 Give retained failed pages their own group | No separate group | Close by default. Explicitly retained tabs stay in their task group with an error marker. Callers can filter by `error`. |

## Trade-offs and UI follow-up

- Base idle skips on `document.readyState`. Waiting for `networkidle` could prevent activity indefinitely on pages with persistent connections or polling.
- `leftPage` means Waymark observed the address change during this action. It excludes unobserved navigation.
- Log cutoffs, skips and yielding control at debug or info level. Keep warnings for actual errors, a skipped return or incomplete restoration.
- Wait at most 30 seconds for verification. `matched` means signals disappeared. The caller must still check the target content.
- Cleanup accepts task and error filters. There is no unfiltered global clear.
- Automatic recovery needs a browser that can reconnect. If the desktop process exits, restart the app first.
- This change leaves both the desktop and console UI alone. To display readiness and recovery details, read the structured idle audit fields directly.
