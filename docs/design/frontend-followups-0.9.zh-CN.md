# Waymark 0.9 前端接入事项

[English](frontend-followups-0.9.md)

> **2026-12-27 · 0.40.2** — 控制台现已区分已加载、已收起和未打开的标签页，见[标签页状态](../memory.md)。任务闲置后默认保留标签页。

## 标签显示

- **标签组样式。** 外壳从 `window.agentShell.list()` 和 `tabs:changed` 读取标签的 `groupId`、`groupName`、`color`、`groupCollapsed`。优先使用后端组名和颜色；仅在后端折叠值发生变化时更新本地折叠状态，避免标题更新覆盖用户操作。缺少 `groupId` 时按无组标签显示；`taskId` 仍可提供任务归属。MCP `tab_groups list` 返回同名样式字段及该组的 `pages`。
- **休眠标签。** 0.9 不丢弃普通后台标签，当前列表也没有 `discarded` 字段。后续后端若实现回收，建议在上述列表和事件及 MCP `tabs list` 的标签对象中新增可选布尔字段 `discarded`。仅在它为 `true` 时显示「已休眠」，保留标题及任务组；点击仍走原有激活接口。在后端发回 `false` 后清除标记。缺失字段或任务状态为 `idle` 不代表标签已休眠。
- **任务闲置结束。** `GET /api/tasks`、`GET /api/tasks/:id` 及 `/api/events` 的 `task` 事件会使用终态 `status: "idle"`。显示「闲置结束」，可查看历史；不要将此状态视为仍在运行或渲染错误。收到 `task-removed` 的 `{id}` 后刷新任务列表，不删除本地历史页中的现有记录。

## 控制台技能

建议先在现有 Skills 页展示条目和详情，不单独增加运行按钮。技能是 Markdown 和执行记录，本版没有「执行技能」接口。

- `GET /api/skills` 返回 `name`、`description`、`sites`、`runs`、`createdAt`，可选 `lastRunAt`、`fromTask`。点击条目后用 `GET /api/skills/:name` 取 `markdown`；按非可信内容渲染。
- 可在任务详情新增「保存为技能」：调用 `POST /api/tasks/:id/skill`，传 `name`、`description` 和可选的 `goal`、`steps[]`、`notes[]`。成功返回 HTTP 201；重名返回 HTTP 409，保留用户填写的内容并提示改名。MCP `mark_skill_run` 仅更新 `runs`、`lastRunAt`，不要接成运行按钮。

## 新步骤文案

任务详情接口 `GET /api/tasks/:id` 返回 `steps[].action`、`steps[].text`；首页和工作胶囊使用 `Task.currentStep`。优先用稳定的 `action` 映射历史步骤。当前步骤没有独立的工具 ID 时，给现有 `stepText` 映射添加下表英文原文及中文；保留原有页面标题后缀。

| `action` | 英文键 | 简体中文 |
| --- | --- | --- |
| `grep` | Searched the page | 搜索了页面 |
| `upload` | Selected files for upload | 选择了待上传文件 |
| `diff` | Compared page snapshots | 比较了页面快照 |
| `tab_groups` | Managed tab groups | 管理了标签组 |
| `save_skill` | Saved a skill | 保存了技能 |
| `list_skills` | Looked up skills | 查阅了技能 |
| `mark_skill_run` | Recorded a skill run | 记录了技能使用 |
| `pdf` | Saved the page as PDF | 将页面保存为 PDF |
| `windows` | Managed browser windows | 管理了浏览器窗口 |
| `history` | Searched browsing history | 搜索了浏览记录 |
