# neo2 后端接口

[English](neo2-CHANGES.md)

> **2026-12-27 · 0.40.2** — 以下是早期接口。上传总量默认上限已改为 2 GiB。外壳现通过 `src/app/shell/tabstrip.js` 读取组样式。`full` 工具列表保留独立技能工具，`extended` 使用 `skills`。

## 标签组与窗口

- `tab_groups list` 返回 `groups[{id, taskId, mine, groupName, color, groupCollapsed, pages}]`。每个任务沿用原有的唯一 `groupId`。
- `update` 接受 `name`、`color`（`#RRGGBB`）、`collapsed`。省略 `groupId` 时使用当前任务组。组属性记在任务的 `group` 对象中。
- `move` 将 `page` 移入当前任务组，`remove` 将它移出。两者都保留 `taskId`，拒绝其他任务的标签。
- Electron 将组成员、`groupName`、`color` 和 `groupCollapsed` 写入原生标签数据，并通过现有事件 `tabs:changed` 推送。移出组时清除组字段。任务更新事件也携带 `task.group`。
- 外壳绘制组名称和颜色时，应优先读取推送值。合并折叠状态时，应只应用发生变化的 `groupCollapsed` 值，避免标签标题更新覆盖用户在界面执行的折叠操作。
- `windows` 使用 `action: list|create|new|close`。新窗口复用一个任务标签及其 Profile，返回 `{window, page}`。列表包含主窗口和 MCP 新建的窗口。关闭要传 `windowId`，且只能关闭本任务创建的窗口。

## 技能

- 技能位于任务目录同级的 `skills/<name>/SKILL.md`。Markdown 包含站点、目标、步骤和注意事项。审计动作按任务筛选；技能不复制表单值、上传路径或站内 URL 的查询参数。
- `save_skill` 接受 `name`、`description`，以及可选的 `goal`、`steps[]` 和 `notes[]`。`mark_skill_run` 更新 `runs` 和 `lastRunAt`，不执行步骤。
- `GET /api/skills` 返回 `[{name, description, sites, runs, lastRunAt?, createdAt, fromTask?}]`。`GET /api/skills/:name` 另带 `markdown`。旧的本地 Markdown 技能仍可读取。
- `POST /api/tasks/:id/skill` 接受相同描述字段。使用空请求体时，从任务名和已有成功动作生成技能，命名为 `task-<id>`。重名返回 HTTP 409。

## 页面工具

- `act` 捕获文件选择器时返回 `fileChooserOpen: true` 和 `multiple`；同一会话用不带 ref 的 `upload` 完成它。文件在 Waymark 主机上按[上传目录白名单](../security.md)解析。总大小上限通过 `config/local.json` 的 `uploads.maxBytes` 配置，默认 25 MiB。审计保存文件名和大小。
- `diff` 对比同一标签的上一次快照。`snapshot`、`grep over=ax`、`diff` 和带回读的 `act` 都更新该基线；删除行上的 ref 属于旧快照。
- `read` 保留已有 `offset/limit`，CLI 和 MCP 调用方式不变。它返回可分页文本的 `totalLength` 和下一段的 `nextOffset`，两者均以 UTF-16 代码单元计数。复用现有接口无需额外的结果缓存和输出 ID；过滤后，偏移和总长度都针对过滤文本。
- `pdf` 在下载目录保存文件，返回服务器本地 `path` 和 `bytes`。`history` 默认仅查询本任务标签上的 HTTP(S) 导航，`since`、`until` 都含边界。只有允许跨任务访问时，`scope: "all"` 才能查询本实例的所有记录。

## 局限

- 未修改外壳绘制代码；现有外壳不会读取组名、颜色和折叠状态的覆盖值，成员变化已接入现有分组显示。
- 分段读取重新读取实时页面，页面中途变化时两段可能不再连续。
- 浏览历史不导入本实例升级前或其他浏览器中的访问记录。
- MCP 创建的副窗口包含一个网页，没有独立的地址栏和标签栏。
