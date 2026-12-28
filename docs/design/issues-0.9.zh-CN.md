# Waymark 0.9：Issue 验收对照

[English](issues-0.9.md)

> **2026-12-27 · 0.40.2** — 下列路径、函数名和验收结果对应 0.9。桌面设置现用 `data/electron-settings.json` 覆盖共享设置。任务闲置后默认保留标签页。单次调用等待恢复的 14.8 秒和浏览器重新启动的时限分开计算。

PR 关闭语句：`Closes #25, closes #26, closes #27, closes #29, closes #30, closes #31, closes #32`。[#28](https://github.com/guangxiangdebizi/waymark-browser/pull/28) 是 0.8.0 的发布 PR，不列入关闭语句。

| Issue 条目 | 结果 | 实现与验证 |
|---|---|---|
| #25.1 初始化返回会话 ID | 已实现 | `src/server.ts:startServer` 为 Streamable HTTP 分配 `Mcp-Session-Id` 和独立任务；`tests/backend_e2e.ts`：independent MCP identities。 |
| #25.2 `tabs list mine:true` 按会话过滤并显示会话名 | 本次补上会话名 | `src/browser/BrowserRuntime.ts:taskTabs` 按任务过滤；`src/tasks/tabs.ts:describeTab` 返回 `sessionLabel`；`tests/backend_e2e.ts`：同名客户端的两个会话。 |
| #25.3 `navigate`、`act` 跨任务写入显式冲突 | 已实现，补全回归 | `src/browser/BrowserRuntime.ts:writeGuard` 返回 `warnings`；启用 `forbidCrossTask` 后拒绝并返回 `TAB_OWNED_BY_OTHER_TASK`；`tests/backend_e2e.ts`：cross-task policy。 |
| #25.4 无会话 ID 时公开隔离状态 | 本次补上 `tabs` 输出 | `src/server.ts:startServer` 区分有状态 MCP、按连接分配身份的兼容调用和显式共享的 stateless CLI；`src/mcp/server.ts:createMcpServer` 在 `whoami`、`tabs list` 中返回 `isolation`。 |
| #26.1 指针与访问使用不同预算 | 已实现 | `src/browser/IdleController.ts:IDLE_ACTION_BUDGET_MS`：`move` 2 秒、`visit` 10 秒；`tests/idle_controller.test.ts`：pointer move cut off、renderer never answers。 |
| #26.2 记录准备状态、实际开始和完成的步骤 | 本次补上 | `src/browser/IdleController.ts:tick` 记录 `pageReadyState`、已开始的 `steps`、完成数 `stepsDone`、最后开始步骤在校验后计划中的零基索引 `reachedIndex`，以及 `cutOff` 和 `cutReason`；`tests/idle_controller.test.ts` 验证截断进度。 |
| #26.3 访问记录区分离页和恢复结果 | 本次补上 | `src/browser/IdleController.ts:tick` 分开记录 `leftPage` 和 `restored`；未离页记 `not-needed`，离页后报告恢复结果，包括中途关闭的 `closed`；`tests/idle_controller.test.ts` 验证未离页、离页后截断、标签关闭和恢复失败。 |
| #26.4 页面未完成加载时跳过 | 本次补上 | `src/browser/IdleController.ts:tick` 只在 `document.readyState === 'complete'` 时开始计划；未满足时记 `idle.skip`（debug）；`tests/idle_controller.test.ts` 验证 planner 和输入不执行。 |
| #26.5 不把 idle warning 算进业务成功率 | 已实现，补回归 | `src/insights/Insights.ts:isAction` 只计算业务动作允许列表中的 `success` 和 `failure`；`idleRan` 也排除 debug 跳过和截断诊断，防止重复计入 idle 活动；`tests/idle_insights.test.ts` 验证两种口径。 |
| #27.1 启动时说明载体 | 已实现 | `package.json:scripts.start` 和 `src/index.ts` 说明 Chromium 服务没有桌面窗口，并给出 `npm run app`。 |
| #27.2 让 `npm start` 改启桌面应用 | 不改入口 | 已提供明确的 `npm run app` 与 `npm run server`；兼容入口保留既有脚本行为。 |
| #27.3 文档对比两种形态 | 本次补上 | [中文快速上手](../quickstart/README.zh-CN.md#桌面应用与-chromium-服务)和[英文快速上手](../quickstart/README.md#desktop-app-and-chromium-server)列出能力差异。 |
| #27.4 纯服务的 `challenge human_start` 明确拒绝 | 本次补上 | `src/mcp/server.ts:createMcpServer` 返回 `HUMAN_TAKEOVER` 和桌面启动指令，不查询或改动验证作业；`tests/challenge_server_mode.test.ts` 验证两种形态的 MCP 返回。 |
| #29.1 共享能力开关 | 已实现 | `src/config.ts:loadConfig` 按 `default.json` → 形态配置 → `config/local.json` → `settingsFile` 加载；默认两种形态都使用 `data/settings.json`；`tests/backend_tasks.test.ts`：configuration merges。 |
| #29.2 运行设置文件缺失时给出提示 | 本次补上 | `src/config.ts:loadConfig` 在启动诊断报告缺失的实际路径；文件可手动创建，不在启动时写文件；`tests/backend_tasks.test.ts`：configuration provenance。 |
| #29.3 `evaluate` 错误指出实际配置路径 | 本次补上 | `src/browser/BrowserRuntime.ts:evaluate` 指出实际本地覆盖文件和运行设置文件；重启后生效；`tests/backend_e2e.ts` 验证禁用时的错误路径。 |
| #30.1 断连恢复遵守总预算并尽早返回 | 已实现 | `src/browser/Recovery.ts:recover` 总预算 14.8 秒；`src/browser/BrowserRuntime.ts:recoverBrowser` 失败返回 `BROWSER_DEGRADED` 并安排后台重连；`tests/backend_e2e.ts`：actual Chromium disconnect。 |
| #30.2 批量关闭或自动回收 | 已实现 | `src/browser/BrowserRuntime.ts:tabs`、`tidyTask` 提供按任务、错误和闲置时间过滤的批量关闭，以及任务结束后的回收；CLI：`waymark tabs close --task mine`。 |
| #30.3 `tabs list` 显示降级且查询不启动新一轮恢复 | 已实现，补 CLI 显示 | `src/browser/BrowserRuntime.ts:taskTabs` 返回 `degraded` 和缓存；后台按 30 秒间隔安排恢复；`tests/backend_e2e.ts`：scheduled browser self-heal；`cli/tests/test_cli.py:test_task_tabs_show_degraded_and_failed_tabs` 验证缓存非空时仍显示降级。 |
| #31.1 `read` 返回结构化验证状态 | 已实现，补回归 | `src/browser/BrowserRuntime.ts:read`、`src/challenge/ChallengeBroker.ts:challengeSummary` 返回 `challenge.kind: interstitial`、状态、作业 ID 和行动提示；`tests/backend_e2e.ts` 使用本地验证页。 |
| #31.2 支持 `wait {challenge:"passed"}` | 已实现 | `src/challenge/ChallengeBroker.ts:waitPassed` 被动观察验证信号，返回 `matched`；`tests/backend_e2e.ts`：passive interstitial detection and wait for local human clearance。 |
| #31.3 给出需要人工处理的信号 | 已实现 | `src/challenge/ChallengeBroker.ts:challengeSummary` 提示 `request_human_help`，验证页在等待结束后仍存在时可转 `human_required`；`tests/backend_e2e.ts` 验证本地等待超时及状态。 |
| #32.1 `tabs open` 失败时默认回收 | 已实现 | `src/browser/BrowserRuntime.ts:tabs` 返回 `closed:true`，`keepOnError:true` 可保留；`tests/backend_e2e.ts`：failed open cleanup。 |
| #32.2 `tabs list` 标注失败页 | 已实现，补 CLI 标记 | `src/browser/BrowserRuntime.ts` 标记 `NAVIGATION_FAILED`，`src/tasks/tabs.ts:describeTab` 返回 `error`；`cli/tests/test_cli.py:test_task_tabs_show_degraded_and_failed_tabs` 验证纯文本和 JSON。 |
| #32.3 按失败状态或排除指定页批量关闭 | 已实现 | `src/tasks/tabs.ts:matchesCloseFilter` 按 `filter.error` 过滤，`src/browser/BrowserRuntime.ts:tabs` 接受 `exceptPage`；`tests/backend_e2e.ts`：filtered bulk close；CLI：`waymark tabs close --task mine --errors --except-page ID`。 |
| #32.4 保留失败页时另分分组 | 不设独立分组 | 默认回收；显式保留时按任务归组并显示错误标记，调用方用 `error` 筛选。 |

## 取舍与界面后续

- idle 跳过按 `document.readyState` 判断，不等待 `networkidle`，避免长连接或持续轮询的页面一直无法执行。
- `leftPage` 表示 Waymark 在本次操作中观察到地址离开，不把未观测到的跳转记为离页。
- idle 截断、跳过或让出控制权记为 debug 或 info；实际操作异常、返回跳过或恢复未达到原状态仍保留 warning。
- 验证等待上限为 30 秒；`matched` 表示未再观察到验证信号，调用方仍需检查目标内容。
- 清理命令支持限定任务和错误，不提供无过滤条件的全局清空。
- 自动恢复需要可重连的浏览器；桌面进程退出后先重新启动应用。
- 本次不改桌面或控制台界面；需要显示就绪状态和恢复细节时，直接读取 idle 审计的结构化字段。
