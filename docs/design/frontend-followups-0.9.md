# Waymark 0.9 frontend integration notes

[简体中文](frontend-followups-0.9.zh-CN.md)

> **2026-12-27 · 0.40.2** — The console now distinguishes loaded, suspended and unopened tabs. See [tab states](../memory.md). Idle tasks keep their tabs by default.

## Tab display

- **Group style.** The shell reads `groupId`, `groupName`, `color` and `groupCollapsed` from `window.agentShell.list()` and `tabs:changed`. Prefer the backend name and color. Update the local collapsed state only when the backend value changes so a title update leaves the user's choice intact. Without `groupId`, show an ungrouped tab. `taskId` can still identify the owning task. MCP `tab_groups list` returns the same style fields and the group's `pages`.
- **Suspended tabs.** Version 0.9 leaves ordinary background tabs loaded. The list has no `discarded` field. If the backend later reclaims tabs, add an optional boolean `discarded` to tab objects in the list, events and MCP `tabs list`. Show “Suspended” only when it is `true`. Keep the title and group. Clicking still uses the existing activation call. Clear the mark when the backend sends `false`. Neither a missing field nor an `idle` task implies suspension.
- **Tasks that went idle.** `GET /api/tasks`, `GET /api/tasks/:id` and the `task` event on `/api/events` use `status: "idle"` as an end state. Show “Ended after inactivity” and keep history available. Treat it as neither running nor a rendering error. On `task-removed` with `{id}`, refresh the task list and retain existing records in local history.

## Skills in the console

Start with entries and details on the existing Skills page. Leave out a Run button. A skill consists of Markdown and a run record. This version has no endpoint for executing a skill.

- `GET /api/skills` returns `name`, `description`, `sites`, `runs`, `createdAt` and optionally `lastRunAt` and `fromTask`. On selection, get `markdown` from `GET /api/skills/:name`. Render it as untrusted content.
- Add **Save as skill** to task details. Call `POST /api/tasks/:id/skill` with `name`, `description` and optional `goal`, `steps[]` and `notes[]`. Success returns HTTP 201. A duplicate returns HTTP 409. Keep the user's input and ask for a different name. MCP `mark_skill_run` only updates `runs` and `lastRunAt`. Keep it separate from any Run button.

## New step labels

`GET /api/tasks/:id` returns `steps[].action` and `steps[].text`. Home and the activity pill use `Task.currentStep`. Prefer the stable `action` key for past steps. If the current step lacks a tool ID, add these exact English keys and their Simplified Chinese translations to the existing `stepText` map. Keep the page title suffix. The Chinese edition lists the corresponding localized strings.

| `action` | English key |
| --- | --- |
| `grep` | Searched the page |
| `upload` | Selected files for upload |
| `diff` | Compared page snapshots |
| `tab_groups` | Managed tab groups |
| `save_skill` | Saved a skill |
| `list_skills` | Looked up skills |
| `mark_skill_run` | Recorded a skill run |
| `pdf` | Saved the page as PDF |
| `windows` | Managed browser windows |
| `history` | Searched browsing history |
