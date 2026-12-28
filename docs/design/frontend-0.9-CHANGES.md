# Waymark 0.9 frontend delivery notes

[简体中文](frontend-0.9-CHANGES.zh-CN.md)

> **2026-12-27 · 0.40.2** — This describes the 0.9 archive and its assumptions. The current UI has nine languages and separate catalogs. `/insights` now redirects to `/home#/insights`. Pass `nextBefore` back unchanged, since it can include an ID. For current notifications use `POST /api/notifications/test` with a `channel`.

This covers section 3 of DESIGN_0.9 (the single-page console and browser shell) and the handoff bar, outline and pill from 1.3 and 1.4. The baseline is the 0.8.0 frontend. The zip uses repository-relative paths so you can unpack it over the repository root.

## 1. Preview and acceptance checks

| Method | Instructions and results |
|---|---|
| `preview/preview.html` | Double-click this static console preview. All scripts and mock data are inline. Routes include `#/`, `#/history`, `#/history/f4n6b0yt` (failed task), `#/history/t7k2m9qa` (running task), `#/skills`, `#/agents` and `#/settings`. Choose English with `?lang=en`. The theme follows the system unless changed in Settings. |
| `preview/preview-shell.html` | Static shell preview. The mock bridge simulates `agentShell`. Try `?tabs=10` or `?tabs=40` for tab count, `&active=8` to select a tab, `&panel=0` to close the side panel and `&lang=en` for English. A drawn sample page demonstrates insets, the outline and the handoff bar. |
| `http://127.0.0.1:<port>/home?mock=1` | Preview just the frontend with a real server. It reads `src/web/mock/*.json` and is available only in development when `src/web/mock` exists. |
| `npx tsx scripts/build-preview.ts [outDir]` | Regenerate both preview files. Output defaults to `dist/preview/`. |
| `python3 tests/preview/strip_acceptance.py dist/preview/preview-shell.html` | Tab strip acceptance script for DESIGN section 5, item 1. Run at 1440 px and 900 px. All 23 of 23 checks passed locally. |
| `screenshots/*.png` | Headless Chrome captures of each console page in light and dark mode, in English and at 900 px. Shell views cover 10 tabs, 40 tabs, the handoff bar, the All tabs overlay and dark mode at 900 px. |

## 2. Files

| Path | Change | Contents |
|---|---|---|
| `src/web/console.ts` | Added | `consoleHtml(language, options)` returns the console HTML framework and all CSS. Variable sets cover light, dark and system themes. Force a choice with `html[data-theme]`. Below 860 px the left navigation moves to the top. `console.js` renders the content. |
| `src/web/consoleRoutes.ts` | Added | `mountConsole(app, config)` registers `GET /home` (console and new tab), `/assets/console.js`, `/assets/clients.js` and development-only `/assets/mock/:name`. It redirects `/agents` and `/audit` to `/home#/history` and `/insights` to `/home#/`. For one release, `?classic=1` still opens the old 0.8 pages. |
| `src/web/consoleApi.ts` | Added | Type declarations only. They document the frontend's reading of the section 2 API for backend comparison. See section 4 for fields marked “frontend assumption”. |
| `src/web/mock/*.json` | Added | Nine fixtures follow section 2 — summary, tasks, task-details, human-help, clients, skills, storage, settings and status. The mock adapter shifts timestamps on load so `2026-12-08T02:30:00Z` represents the current time. |
| `src/app/shell/console.js` | Added | Single-page console with hash routing, six pages, dialogs, menus, toast messages, live SSE updates with a five-second polling fallback and a `?mock=1` backend. |
| `src/app/shell/clients.js` | Added | Shared client colors and letter avatars for clients and sites. Both the shell and console use initials in place of vendor logos. |
| `src/app/shell/tabstrip.js` | Added | Chrome-style sizing, horizontal scrolling, active tab visibility, fixed close buttons, width locking under the pointer, alignment of the next tab after closing, group pills that collapse, expand, dim on completion and flash for help, client color dots, All tabs overlay, drag to reorder, middle-click to close and double-click on blank space to open a tab. |
| `src/app/shell/renderer.js` | Rewritten | Toolbar with AI status pill, console button and ⋯ menu. Page area with handoff bar, outline and activity pill with takeover. Side panel with pending requests, the current tab's task card and activity timeline. Also handles overlays, data loading and subscriptions. |
| `src/app/shell/index.html` | Rewritten | New strip structure with ‹ › buttons, viewport and All tabs button, toolbar, `#pagezone` and simplified panel. Removed the Agent manager and Insights buttons. Moved panel settings into the console. |
| `src/app/shell/shell.css` | Rewritten | Styles for the strip, group pills, page area, overlays and panel. Dark mode also supports `data-theme`. At 980 px buttons move into ⋯. At 760 px only the dot remains in the pill. |
| `src/app/shell/mock-bridge.js` | Added | Fake `agentShell` for previews and tests only. `index.html` never loads it. Packaging can exclude it from dist. |
| `src/app/shell/i18n/` | Changed | Appended 276 lines of 0.9 messages in Chinese and English. The six other languages fall back to English. |
| `src/app/shell/i18n.cjs` | One line changed | For `file:` pages without `?lang=`, use `<html lang>`. The preview now defaults to Chinese. The shell still gets its language from electron-main. |
| `src/app/preload.cts` | Changed | New IPC methods in section 5. |
| `src/server.ts` | Two changes | Added `import { mountConsole }` and replaced `app.get('/home', …homeHtml…)` with `mountConsole(app, config)`. Everything else stays the same. |
| `scripts/build-preview.ts` | Added | Generates both preview files. |
| `tests/preview/strip_acceptance.py` | Added | Tab strip acceptance checks using Python Playwright. |

The console now serves `/home`. I left the unused `src/web/home.ts` and `src/app/shell/home.js` in place for you to decide whether to remove. The agents, insights and dashboard pages remain available only with `?classic=1`.

Check that `scripts/copy-app-assets.mjs` copies the new `console.js`, `clients.js` and `tabstrip.js` from the shell directory into dist. If it copies the whole directory, no change is needed.

## 3. Interaction details

### Tab strip (U1–U3)

- **Width.** Subtract the brand, plus button, All tabs button and 44 px drag area from the strip width. Divide the space left after group pills by the number of tabs. Clamp the result to 72–240 px. Below 72 px, show ‹ › buttons and faded edges and convert vertical wheel movement to horizontal scrolling. Hide titles below 104 px. If tabs would fall below 132 px, show just the client initial in group pills. Keep the task name in the tooltip and All tabs list.
- **Close button.** Position it absolutely 8 px from the right. Keep the icon 10 px from the left. Set `opacity:0` on inactive tabs without hover. Preserve its position and hit area.
- **Closing several tabs.** Lock widths when the pointer enters the strip. Allow the content to grow and fill any gap at the end. Redistribute space 320 ms after the pointer leaves. On each close, remember the closed position and next tab. If a group pill appears or disappears on redraw, scroll or pad the start to align that tab with the old position. The close button stays under the pointer across group boundaries. Tests clicked ten times in succession with 50 tabs at both 1440 and 900 px and also checked 12 tabs without scrolling. No wrong tab closed or became active.
- **Active tab.** Scroll it into view if obscured after activation, addition or removal. While locked, scroll only when completely hidden to keep the tab under the pointer still. Activating a tab inside a collapsed group expands it.
- **All tabs (Ctrl+Shift+A).** Search and select with the arrow keys and Enter. The list groups tabs by task. Close all N tabs in a group or all N tabs that failed to open.
- **AI tabs.** Keep the usual title. An 8 px dot in the client's color sits at the bottom right of the icon and pulses during actions. A 2 px line in the group color runs under grouped tabs. The group dims when the task ends. Tabs and group pills flash for pending requests.

### Page area (1.3 and 1.4)

The page is a WebContentsView above the shell. Shell HTML cannot draw over it. The shell calls `setPageInsets` to ask the main process to shrink the view, then draws in the margins.

- A pending request on this tab gets a 44 px bar at the top showing “<task name> needs you” and the reason, with **Take over**, **Done** and **Cancel**.
- For a running or waiting task with the AI activity indicator on, draw a 2 px group-colored border. Pulse it during actions. Reserve 28 px at the bottom for a right-aligned pill showing the active client, step and **Take over**. During takeover show “You have control” and **Hand back**. Show a lock icon while input is locked.
- Keep the border for the duration of the task. This resizes the page once at the start and once at the end and avoids a jump on every action.

### Overlays

All tabs and the ⋯ menu must cover the page. On `overlay(true)` the main process returns a still frame and hides the view. The shell dims that frame behind the overlay. Restore the page when the overlay closes.

### Console

Home shows requests for help only when something needs attention. A red count appears on Home in the left navigation. Active task cards update the step and elapsed time live. Fetch `/api/summary` on entry and apply SSE updates afterwards. Stopping a task asks for confirmation and offers to close its tabs. On first use with no tasks, Home shows three connection steps. Below 860 px navigation moves to the top.

## 4. HTTP API dependencies

Section 2 defines these endpoints. A ⚠ marks a frontend assumption that the backend needs to confirm or implement. The UI has fallbacks for HTTP 404 and missing fields.

| Endpoint | Used by | Fields and notes |
|---|---|---|
| GET `/api/summary` | Home | `working, savedSeconds, happeningNow[Task], needsLook[HumanHelp], recent[Task], connected[{kind,label}], degraded?`. ⚠ Treat `needsLook` as a list of HumanHelp objects. Cards need IDs to finish or cancel requests. |
| GET `/api/tasks?q=&client=&needsLook=true&before=&limit=` | History | Returns `{ tasks, nextBefore }`. ⚠ Use `nextBefore` as the cursor, taken from the last item's `startedAt`. |
| GET `/api/tasks?status=working,waiting_human&limit=50` | Shell group names and AI pill | ⚠ `status` accepts comma-separated values. |
| GET `/api/tasks/:id` | Details, shell timeline and group names for finished tasks | `{ task, steps[], tabs[] }` with newest steps first. ⚠ `step.text` is a readable sentence and `step.screenshot` is a screenshot name. |
| POST `/api/tasks/:id/stop` `{closeTabs}` | Home, details and shell panel | |
| POST `/api/tasks/:id/watch` | Home, details and opening a request | |
| ⚠ POST `/api/tasks/:id/skill` | Save as skill | Returns a Skill. On 404 a dialog suggests a message to ask the AI to save it (1.6, phase two). |
| GET `/api/human-help`, POST `/api/human-help/:id/resolve` and `/cancel` | Home, shell handoff bar and panel | HumanHelp has `id, taskId, taskName, client, kind, reason, pageId?, origin?, status, createdAt`. ⚠ The shell also needs its own `tabId`. See section 5. |
| ⚠ POST `/api/human-help/:id/claim` | Take over | Optional. The frontend ignores failures. Activating the tab is what takes effect. |
| ⚠ POST `/api/human-help` `{kind:'other', reason, test:true}` | Send a test notification in Settings | Close this request automatically as soon as the backend sends the notification. |
| GET `/api/clients` | Connected agents and navigation footer avatars | ⚠ Returns `{ mcp, clients:[{kind,label,installed,connected,lastSeen?,setupCommand?,configPath?}] }`. |
| POST `/api/clients/:kind/connect` | One-click connection | ⚠ Returns `{ ok, message? }`. Display the message, for example “Wrote ~/.claude.json and backed up the original.” |
| ⚠ GET `/api/skills` and GET `/api/skills/:name` | Skills | Returns `[{name, description, sites, runs, lastRunAt?, createdAt, fromTask?, markdown?}]`. On 404 show an empty view announcing availability in 0.9.x. |
| GET `/api/storage` and POST `/api/storage/cleanup` `{olderThanDays}` | Settings | ⚠ Cleanup returns `{ freedBytes? }`. |
| GET/POST `/api/settings` | Settings and shell | New keys are `notifyWhenStuck, tidyOnFinish, lockInputWhileWorking, forbidCrossTask, historyDays, theme`. ⚠ Add `showWorking` (show AI activity, required for input locking) and read-only `profiles[{name,label,color,proxy}]`. Keep `uiLanguage, ambientMouseEnabled, slots` from 0.8. POST only changed keys. |
| GET `/api/status` | Shell online, paused and degraded states, diagnostics | ⚠ Also read `degraded` and `version`. |
| GET `/api/events` (SSE) | Console directly, shell via the main process | Events are `task` (Task), `task-removed` (`{id}`), `help` (HumanHelp), `status` (`{paused,degraded,busy}`) and `summary` (`{}`). Accept unnamed messages with `{type,data}` too. Poll if connection fails. |
| GET `/api/audit/events` and `/api/audit/screens/:name` | Shell panel on the user's own tabs and screenshots | Same as 0.8. |

## 5. Shell IPC and main process integration

These new methods can be renamed in `preload.cts` alone.

| Preload method | IPC channel | Behavior |
|---|---|---|
| `closeTabs(ids)` | `tabs:closeMany` | Close error pages or whole groups as the user. Fall back to individual `close` calls. |
| `openConsole(route?)` | `console:open` | Switch to an existing `/home` tab or open one and go to `#/<route>`. Without this method open a new tab. |
| `setPageInsets({top,right,bottom,left})` | `page:insets` | Set page margins in pixels as shown below. |
| `overlay(open)` | `page:overlay` | On `true` capture a frame, return its data URL and hide the view. On `false` restore it. |
| `takeover(tabId, on)` | `task:takeover` | Hand the tab to the user (`human_takeover` freezes task writes to this tab) or return it to the AI. |
| `onWork(cb)` | `shell:work` | Send the full `[{ tabId, taskId, acting, locked, takenOver, step? }]` list on action start, end or change of control. |
| `onHumanHelp(cb)` | `shell:human-help` | Send open requests as `[HumanHelp & { tabId }]`. |
| `onApiEvent(cb)` | `api:event` | Forward `/api/events` as `{type, data}` from the main process. Send `{type:'disconnected'}` on disconnect. |
| `onCommand` | `shell:command` | Add `all-tabs`, `open-console` and `focus-help:<id>`. |

Extend the main process's `summary()` tab data with `taskId?`, `groupId?`, `client?: {kind,label}`, `error?: 'NAVIGATION_FAILED' | null` and `pageId?`. The panel uses the runtime page ID to filter audit events. Keep `owner` and `agent`. When `client` is missing the UI infers the kind from the `agent` text. Keep group members adjacent and insert new tabs at the end of their group. The frontend draws a group pill at the start of each contiguous run.

This reference implementation follows the 0.8 structure. I left `electron-main.ts` unchanged.

```ts
let insets = { top: 0, right: 0, bottom: 0, left: 0 };
// Only the active tab gets insets. Background tabs keep pageSize() for automation.
function layout(): void {
  /* Existing 0.8 contentSize calculation */
  const { width, height } = pageSize();
  for (const [id, { view }] of tabs) {
    const i = id === activeId ? insets : { top: 0, right: 0, bottom: 0, left: 0 };
    view.setBounds({ x: i.left, y: TOP + i.top, width: width - i.left - i.right, height: height - i.top - i.bottom });
  }
}
ipcMain.handle('page:insets', (_e, next: typeof insets) => { insets = { ...insets, ...next }; layout(); });
ipcMain.handle('page:overlay', async (_e, open: boolean) => {
  const view = tabs.get(activeId)?.view;
  if (!view) return null;
  if (!open) { view.setVisible(true); return null; }
  const still = (await view.webContents.capturePage()).toDataURL();
  view.setVisible(false);
  return still;
});
ipcMain.handle('tabs:closeMany', (_e, ids: number[]) => ids.forEach(id => closeByUser(id)));
ipcMain.handle('console:open', (_e, route: string) => {
  const hash = '#/' + (route || '');
  const found = [...tabs].find(([, s]) => s.view.webContents.getURL().startsWith(HOME_URL));
  if (found) { activate(found[0]); if (route) void found[1].view.webContents.loadURL(HOME_URL + hash); }
  else createTab(randomUUID(), HOME_URL + hash, 'user');
});
ipcMain.handle('task:takeover', (_e, tabId: number, on: boolean) => taskStore.setTakeover(tabId, on)); // Implement in the backend, then send shell:work
// Send when an action starts or ends (runtime busy hook) or control changes.
shell.webContents.send('shell:work', [...working.values()]);
// On new or changed requests, send the list and a system notification. Clicking it brings the window and tab forward.
shell.webContents.send('shell:human-help', openHelps.map(h => ({ ...h, tabId: shellIdOfPage(h.pageId) })));
new Notification({ title: t('{0} needs you', [h.taskName]), body: h.reason })
  .on('click', () => { shell.show(); shell.focus(); activate(tabId); shellCommand('focus-help:' + h.id); }).show();
// /api/events forwarding can subscribe directly to TaskStore events in the same process, bypassing HTTP.
shell.webContents.send('api:event', { type, data });
// Keyboard shortcuts in shortcut()
if (ctrl && input.shift && key === 'a') { shellCommand('all-tabs'); return true; }
if (ctrl && input.shift && key === 'h') { /* Same as console:open */ return true; }
// When the theme setting changes
nativeTheme.themeSource = theme === 'system' ? 'system' : theme;
```

The main process enforces input locking (1.4). In the active tab's `before-input-event`, call `event.preventDefault()` when `acting && lockInputWhileWorking && showWorking && !takenOver`. The shell only displays the lock icon on the pill.

## 6. Known limits and follow-up

- The six languages besides Chinese and English fall back to English. The new lines at the end of `translations.cjs`, marked `0.9 console and shell`, can be translated together.
- The Skills UI (1.6) is ready. It depends on `/api/skills` and `POST /api/tasks/:id/skill`. Without backend support it shows an empty view and suggests asking the AI to save the skill.
- The outline and pill change the visible page size once at task start and once at the end. Agents using screenshot coordinates mid-task need to account for this. Consider setting insets before the first action.
- With five groups among ten tabs, for example at 1280 px, tabs can shrink to about 90 px and hide their titles. This does not happen with the usual one or two groups.
- `preview-shell.html` uses a drawn sample page as both the web page and the overlay background. The real app uses `capturePage` in the main process.
