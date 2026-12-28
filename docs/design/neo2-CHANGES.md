# neo2 backend interfaces

[简体中文](neo2-CHANGES.zh-CN.md)

> **2026-12-27 · 0.40.2** — These are historical interfaces. The default total upload limit is now 2 GiB. The shell now reads group styles in `src/app/shell/tabstrip.js`. The `full` tool profile keeps the separate skill tools. `extended` uses `skills`.

## Tab groups and windows

- `tab_groups list` returns `groups[{id, taskId, mine, groupName, color, groupCollapsed, pages}]`. Each task keeps its existing unique `groupId`.
- `update` accepts `name`, `color` (`#RRGGBB`) and `collapsed`. Omit `groupId` to use the current task's group. Group properties live in the task's `group` object.
- `move` adds `page` to the current task's group. `remove` takes it out. Both keep `taskId` and reject tabs owned by another task.
- Electron writes membership, `groupName`, `color` and `groupCollapsed` to the native tab data. It sends updates through the existing `tabs:changed` event. Removing a tab clears its group fields. Task update events also carry `task.group`.
- The shell should prefer the supplied name and color. Apply `groupCollapsed` only when its value changes so title updates leave the user's local choice intact.
- `windows` takes `action: list|create|new|close`. A new window reuses one task tab and its profile and returns `{window, page}`. The list includes the main window and windows created over MCP. Closing requires `windowId` and is limited to windows this task created.

## Skills

- Skills live in `skills/<name>/SKILL.md` beside the tasks directory. Each Markdown file records sites, the goal, steps and notes. Filter ledger actions by task. Exclude form values, upload paths and query parameters from site URLs.
- `save_skill` takes `name`, `description` and optional `goal`, `steps[]` and `notes[]`. `mark_skill_run` updates `runs` and `lastRunAt` without running the steps.
- `GET /api/skills` returns `[{name, description, sites, runs, lastRunAt?, createdAt, fromTask?}]`. `GET /api/skills/:name` also includes `markdown`. Older local Markdown skills remain readable.
- `POST /api/tasks/:id/skill` accepts the same descriptive fields. With an empty body, it creates `task-<id>` from the task name and previous successful actions. A duplicate name returns HTTP 409.

## Page tools

- When `act` catches a file chooser, it returns `fileChooserOpen: true` and `multiple`. Call `upload` without a ref in the same session to finish. Resolve files on the Waymark host against the [upload directory allowlist](../security.md). Set `uploads.maxBytes` in `config/local.json` to change the default total limit of 25 MiB. The ledger records file names and sizes.
- `diff` compares against the previous snapshot of the same tab. `snapshot`, `grep over=ax`, `diff` and `act` with a follow-up read all update this baseline. References on deleted lines belong to the old snapshot.
- `read` keeps `offset/limit` and the existing CLI and MCP syntax. It returns `totalLength` for the text available to page through and `nextOffset` for the next part, both in UTF-16 code units. Reusing the interface avoids a separate result cache and output ID. After filtering, offsets and lengths refer to the filtered text.
- `pdf` saves to the downloads directory and returns the server's local `path` and `bytes`. By default, `history` covers only HTTP(S) navigation in this task's tabs. Both `since` and `until` are inclusive. Only callers with cross-task access can use `scope: "all"` to query the whole instance.

## Limits

- This change left shell rendering alone. The existing shell ignores overrides for group names, colors and collapsed state. Its grouping display already reflects membership changes.
- Each partial read reads the live page again. Consecutive parts can drift apart if the page changes.
- History excludes visits from before this instance's upgrade and from other browsers.
- A secondary window created through MCP holds one page and has no address bar or tab strip of its own.
