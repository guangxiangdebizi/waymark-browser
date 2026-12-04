# 路线图

[English](ROADMAP.md) · [参与贡献](CONTRIBUTING.zh-CN.md)

Waymark Browser 公开开发，下面每一项都欢迎认领。每项写清：要解决什么、代码现在到哪一步、从哪些文件下手、做到什么程度算完成。带 [`good first issue`](https://github.com/guangxiangdebizi/waymark-browser/labels/good%20first%20issue) 标签的是拆好的小任务，[`help wanted`](https://github.com/guangxiangdebizi/waymark-browser/labels/help%20wanted) 是较大的项。想做哪一项，先在对应 issue 下留言认领，避免两个人做重；尽早开 draft PR 也欢迎。中文、英文都可以。

## 已经完成

这些出自同一轮设计，已经在当前源码中实现。请在它们之上继续，不用重做。0.7.5 新增项待发布。

| 内容 | 版本 | 位置 |
|---|---|---|
| `page` 可省略：默认本会话当前标签页，另有 `current`、`opened`、`active`、`url:` 引用；结果里注明用的是哪一页（`pageFrom`） | 0.7.0 | `src/browser/PageRef.ts`、`BrowserRuntime.resolvePage` |
| 参数宽容（`wait {ms}`、`navigate {url}`、`tabs open`、`fill` 传对象），`USAGE` 错误自带示例 | 0.7.0 | `src/mcp/normalize.ts` |
| 带下一步提示的错误码（`PAGE_CLOSED` 附谁关的和最后地址、`PAGE_UNKNOWN`、`PAGE_REQUIRED`、带原因的 `STALE_REF`、`PAUSED`、`CONNECTION_LOST` 等），CLI 按错误码给退出码 | 0.7.0 | `src/errors.ts`、`cli/src/waymark_browser/client.py` |
| 会话通知：上次调用以来被关闭或崩溃的标签页 | 0.7.0 | `BrowserRuntime.takeNotices` |
| Windows CLI：各种控制台都输出 UTF-8、`--ascii`、`waymark call` 支持 `key=value` / `@文件` / stdin 传参 | 0.7.0 | `cli/src/waymark_browser/cli.py` |
| `auth_status`：按站点自己的回答判断是否登录，不返回 cookie 值；github.com、google.com、x.com、claude.ai 的配方已核对 | 0.7.0 | `src/browser/AuthProbe.ts`、`src/browser/authRecipes.ts` |
| 分段读和按模式读（`read` 的 `offset` / `grep`） | 0.6.1 | `BrowserRuntime.read` |
| 接管卡片统计页面（含子框架）声明的控件 | 0.7.4 | `src/browser/declaredControls.ts` |

## 现在做（help wanted）

### 动作自带期望（`expect`）

- **要解决什么。** 最常见的一来一回是「点一下，再 snapshot 或 read 看看成没成」，每次都多一轮模型往返和几千 token。
- **现状。** `act` 会返回 `changes`（新出现、消失、变化的元素），`wait` 能等一个条件。两者都不接受期望；动作没达到 Agent 想要的状态时，也没有一份最小上下文说明原因。
- **从哪下手。** 新建 `src/browser/Expect.ts`，一个检查器覆盖 `url`、`title`、`text`、`noText`、`selector`、某个 ref 的状态和 `opened`，供 `act`、`navigate`、`wait` 共用。在 `BrowserRuntime.actMetered` 里页面稳定之后、`changes()` 之前接入；schema 在 `src/mcp/server.ts`。期望没达成不算 MCP 错误（动作确实执行了，盲目重试提交类操作有害），CLI 以 3 退出。DOM 检查要放在页面脚本改不了的地方（隔离世界或 locator），账本里不记期望文本，只记长度（和 `grep` 一样）。
- **验收。** 本地夹具页上：延迟出现的「Added」通过并报告 `waitedMs`；没选尺码时失败，`context` 里有页面提示和无效字段，且不是 `isError`；页面改写 `String.prototype.includes` 也不能让检查通过；账本记录跑了哪些检查和结果，但没有期望文本。

### 一次调用跑多步（`batch`）+ 按描述定位（`find`）

- **要解决什么。** 「打开、等待、读取、判断」每步一次模型往返；页面出来之前 Agent 不知道 ref，没法提前写好脚本。
- **现状。** 未开始。Insights 已经能找出重复的步骤序列（`src/insights/Insights.ts` 里的 `repeated_sequence`）。
- **从哪下手。** 先做 `find`：`act` 里支持 `{ "find": { "role": "button", "name": "Search" } }`，`fill` 的字段可以用标签文字作键，都在一次 capture 里解析：先精确匹配，再唯一的不区分大小写包含匹配，否则返回 `AMBIGUOUS_TARGET` 和最多 5 个候选。再做 `batch`：新建 `src/browser/Batch.ts`，步骤以工具名作键，支持 `expect`、`if`、`stop`、`as`，有步数上限和时间预算，从不重试，每步之前检查暂停和验证。
- **验收。** 夹具上的 5 步流程只有 1 次 MCP 调用，账本里 1 条 `mcp.call`、步骤条目同属一个 batch id；有歧义的那步停下，返回 `failedAt`，之后没有任何输入；第 1 步执行时暂停，后面的步骤以 `PAUSED` 停止；遇到验证时带验证 id 停下。

### 增量 `snapshot` / `read`

- **要解决什么。** Insights 统计到不少对没变化的页面重复拍快照，每次都要付整页的 token。
- **现状。** `act` 已经按上一次快照报告变化；`snapshot` 和 `read` 每次都返回全部内容。
- **从哪下手。** `BrowserRuntime.snapshot` / `capture` 和 `read`。在内存里按「会话 × 标签页」保存基线；`snapshot {since: "last"}` 返回 `unchanged` 或新增 / 消失 / 变化的行（超过上限退回全量）；`read` 返回短 `hash` 并接受 `ifNoneMatch`。复用 `act` 计算 `changes` 的那段差异逻辑。
- **验收。** 连续两次 `snapshot {since: "last"}`，第二次为 `unchanged`；改一个复选框后只有一行变化；两个会话的基线互不影响。

### 标签页 / 工作区恢复

- **要解决什么。** 重启之后标签页全没了，Agent 记住的 page id 全部失效。
- **现状。** 会话 cookie 能跨重启保留（`data/electron-profile/waymark-session-cookies.json`），标签页不能。
- **从哪下手。** 在会话 cookie 副本旁边写一个工作区文件，标签变化时更新；恢复时懒加载（先显示占位标签，人或 Agent 第一次用到时再加载），page id 保持不变。显示过提交结果的页面、非 http 页面和下载页不重新加载，访问时返回 `PAGE_CLOSED`，`closedBy.kind` 为 `restart`。相关文件：`src/app/electron-main.ts`、`src/app/shellTabs.ts`、`BrowserRuntime.launch` / `register`。
- **验收。** 3 个标签页（其中 2 个由 Agent 打开）stop 再 start 后 id 和 `openedBy` 不变；读取其中一个会触发加载并带 `tab_restored` 通知；提交结果页不会被再次请求；有设置项可以关闭。

### 嵌套框架里的拖动滑块分类（#18）

- **要解决什么。** #18 报告：嵌套框架里的拖动滑块没有被归为滑块验证，本地滑块求解就轮不到。
- **现状。** 0.7.4 起，接管卡片会统计页面及其子框架声明的控件（例如 `slider 1 · button 2`），只给人看，检测还没有用到它。
- **从哪下手。** `src/challenge/ChallengeBroker.ts`（检测和重新分类）、`src/browser/declaredControls.ts`、`tests/declared_controls_e2e.ts`。第一步是做一个滑块藏在两层框架里的本地夹具页。
- **验收。** 嵌套夹具被识别为 `slider` 并在本地解开，现有验证相关测试全过，只是提到验证码的页面仍然不被误判。

### 公开的 token 基准

- **要解决什么。** Waymark 的设计目标之一是让 Agent 的上下文更小（文本快照、本地输入和 OCR、简短的拒绝信息），但还没有和其他浏览器 MCP 对比输入 / 输出 token 的实测。
- **现状。** 目前没有数据。`benchmarks/agentshield` 对比的是在公开检测器下的可识别性，`benchmarks/memory` 测内存。数据面板会按会话估算 token，并标注为估算。
- **从哪下手。** 先在 issue 里一起设计：几个固定任务、本地夹具站点、同一模型和提示词、由客户端报告的 token 数、每项多跑几次，复现所需的一切放进 `benchmarks/tokens/`。
- **验收。** 一条命令跑完，结果表和原始日志提交进仓库，方法说明放在旁边。

## 适合新人（good first issue）

### Linux 的 Quickstart

- **要解决什么。** 现在的 Quickstart 覆盖 Windows 和 macOS。Linux 上 CLI 一样能跑（CI 用 `xvfb-run`），但没有教程。
- **从哪下手。** 以 `docs/quickstart/macos-codex.md`（及 `.zh-CN.md`）为模板，新建 `linux-claude-code` / `linux-codex`，在真实的 Ubuntu 桌面上逐条运行，写下实际输出。
- **验收。** 两份文档和其他路径一样分四节，注明验证方式，Quickstart 总入口加上链接。

### 在真 Mac 上核对 macOS

- **要解决什么。** macOS 支持（0.7.3）由 CI 测试，CI 里没有人看着窗口。
- **从哪下手。** 在 Mac 上看：红绿灯按钮是否在标签栏中间；被别的窗口挡住时页面是否继续渲染；⌘ 快捷键、编辑菜单和 `waymark demo` 是否正常。在 issue 里附截图报告；能修的在 `src/app/macos.ts`、`src/app/shell/` 里修。
- **验收。** issue 里逐项写明结果、macOS 版本和芯片；修复附测试，或在 `docs/desktop-app.md` 里说明。

### `auth_status` 配方：核对已登录一侧

- **要解决什么。** bilibili.com、xiaohongshu.com、douyin.com、zhihu.com、taobao.com 的配方标为未核对，置信度较低。
- **从哪下手。** `src/browser/authRecipes.ts` 和 `docs/auth-status.md` 里的核对步骤。需要你在该站点有账号；不要在 issue 里贴 cookie 值或账号名。
- **验收。** 配方在你登录和未登录的配置下分别正确返回 `logged_in` 和 `logged_out`，标为 `verified: true` 并写上日期。

### 插件示例：Python 打字节奏模型、其他 OCR 引擎

- **要解决什么。** `examples/plugins` 里有鼠标轨迹、操作节奏、空闲行为和 ddddocr-beta 的示例，没有 Python 写的键盘模型，也没有 ddddocr 以外的 OCR 引擎。
- **从哪下手。** 协议见 `docs/plugins.md`，模板用 `examples/plugins/pointer_model.py` 和 `examples/plugins/ocr_solver.py`。可以写一个打字节奏模型（按键时长和间隔来自你自己的记录），或者一个基于 PaddleOCR 或 Tesseract 的 OCR 插件。
- **验收。** 按文件头里的设置片段就能跑起来，缺少依赖时能干净地回退，`docs/plugins.md` 里加上链接。

### 更多语言的界面和文档

- **要解决什么。** 界面有 8 种语言（英文、简体中文、日文、韩文、西班牙文、法文、德文、葡萄牙文），还没有繁体中文；Quickstart 只有中英文。
- **从哪下手。** `src/app/shell/translations.cjs` 和 `src/app/shell/i18n.cjs`（见 `docs/localization.md`）；`docs/quickstart/`。
- **验收。** 新语言可选，`npm test` 和 `npm run test:i18n` 通过；或者翻译后的 Quickstart 已从总入口链接。

## 之后

- **保存脚本、数据面板一键转脚本。** 把一个 `batch` 存成有名字的声明式脚本（不含 JavaScript），把数据面板里的 `repeated_sequence` 转成可运行的草稿，ref 还原成角色和名称。依赖 `batch` 和 `find`。
- **人机交接的体验打磨。** 误关 Agent 正在用的标签页可以撤销；标签菜单里「把这个标签交给 Agent」；Agent 关闭不是自己打开的标签页时要确认。
- **显示 Agent 的指针。** 在页面上标出 Agent 正指向哪里。需要一种在 Agent 空闲时几乎不占 CPU 的做法。
