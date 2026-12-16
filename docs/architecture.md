# 技术架构

## 1. 模块边界

| 层 | 目标目录 | 职责 | 可依赖的下层 |
|---|---|---|---|
| L0 core | `src/core/` | 公用类型、错误、配置加载与归一化、选项类型、i18n、纯工具函数和跨层接口 | 无；可用 Node 标准库和第三方包 |
| L1 audit | `src/audit/` | 审计日志与调用方身份 | core |
| L2 capabilities | `src/capabilities/` | 能力提供器、注册表和插件 | core、audit |
| L3 browser | `src/browser/` | 浏览器引擎：会话、标签页、动作、感知和下载 | L0–L2 |
| L4 domain | `src/tasks/`、`src/challenge/`、`src/insights/` | 任务、人工协作、挑战状态机和统计 | L0–L3 |
| L5 adapters | `src/mcp/`、`src/http/`、`src/web/` | MCP 工具、HTTP 路由和 HTML 渲染 | L0–L4 |
| L6 entry | `src/index.ts`、`src/app/` | 启动装配和 Electron 主进程 | L0–L5；不得直接引用 `web` |

### 新代码放哪

- 按职责选目录。选项类型、配置归一化和跨层接口放在 `core`。能力提供器需要页面时，通过 `core` 定义的窄接口接收所需操作。
- 业务状态与规则放在 `domain`；MCP 或 HTTP 参数转换放在对应适配器；HTML 渲染放在 `web`；进程启动和装配放在 `entry`。
- 迁移前，根目录的 `types.ts`、`errors.ts`、`config.ts`、`i18n.ts`、`profiles.ts`、`platform.ts` 归入 `core`；`server.ts` 归入 `http`。

### 两条强制规则

1. **依赖规则**（`npm run lint:arch`）：禁止向上依赖和循环依赖。同层可以引用，但只有 `http` 可以引用 `web`；`capabilities` 禁止引用 `browser`。纯类型引用同样受检查。修复旧违规后，用 `npx depcruise --config .dependency-cruiser.cjs --baseline --baseline-mode shrink-only src` 缩减基线。
2. **体量规则**（`npm run lint:size`）：`src/` 中的 TypeScript 文件和 `cli/src/` 中的 Python 文件最多 600 行；TypeScript 函数体最多 80 行。现有超标项不得增加行数。超标项缩短后降低基线值；达标或删除后移除基线条目。

### 现状（`ab84a6d`）

在仓库根目录运行 `node scripts/archscan.mjs`。扫描统计 64 个 TypeScript 源文件、12,029 行，各层行数为 core 620、audit 596、capabilities 418、browser 4,854、domain 2,276、adapters 1,785、entry 1,480。最大文件为 `src/browser/BrowserRuntime.ts`（2,547 行）。

5 个函数体达到 150 行：`startServer`（317）、`createMcpServer`（279）、`BrowserRuntime.capture`（209）、`attachTaskApi`（205）、`computeInsights`（153）。依赖图有两组环：由 `types.ts` 和 `config.ts` 等 8 个文件组成的一组，以及 `server.ts` 和 `tasks/api.ts` 组成的一组。`capabilities → browser` 有 7 条引用，`browser → capabilities` 有 8 条。

## 2. 动作数据流

1. `snapshot` 为可见交互元素分配短期 `ref`，保存快照文本、元素语义和 SHA-256。
2. `act` 只接收 `ref` 与语义参数；填写值和 OCR 答案不进入审计正文。
3. 执行器根据配置选择指针或剪贴板能力，浏览器本地完成轨迹、输入与等待。
4. 成功/失败事件关联 `basisSnapshotId`、哈希、动作前后 URL、能力版本和耗时。
5. 页面稳定后触发挑战检测；挑战任务异步返回，不以长阻塞 MCP 调用等待人工。

## 3. 能力提供器 SDK

```ts
interface CapabilityProvider<I, O> {
  manifest: {
    id: string;
    version: string;
    kind: 'perception' | 'action' | 'challenge' | 'security' | 'recovery' | 'audit';
    runtime: 'node' | 'python' | 'external-process';
    dataEgress: 'local-only' | 'remote';
    description: string;
  };
  invoke(input: I): Promise<O>;
  health?(): Promise<{ ok: boolean; detail?: string }>;
}
```

提供器只生成结构化结果。`CapabilityRegistry` 负责注册与路由，策略层负责执行权限、资源预算和降级。配置通过 `capabilities.pointer`、`capabilities.challengeOcr`、`capabilities.clipboard` 选择实现。剪贴板默认 `action.clipboard.virtual`；驾驶舱可切换并持久化到 `settingsFile`。

当前内置：

- `action.pointer.bezier`：可配置轨迹与节奏。
- `action.clipboard.virtual`：默认会话内虚拟剪贴板，不访问系统剪贴板。
- `action.clipboard.system`：显式启用的系统全局剪贴板，用于跨应用任务。
- `challenge.ocr.ddddocr`：常驻独立 Python 进程，本地识别，固定输入大小和超时；模型懒加载并复用，避免每次请求重复冷启动。除了读一张图（`classification`），还提供 `vision(op)`：`classify_frames`（多帧合成一帧再读）、`reveal`（按下前后差分出拼图块和缺口）、`slide_match`（独立拼图块图片的经典滑块）、`click_plan`（按顺序点选：提示可以是 DOM 文字、静态图或轮播，`detection` 找候选、逐个识别，检测漏掉的用图形搜索补）。OpenCV 和检测模型在发现滑块/点选时才加载，指针移向组件的同时在后台就绪。

### 能力插槽与插件（已实现）

自动化层按插槽组织：`pointer`（鼠标轨迹）、`ocr`（验证码识别）、`clipboard`（剪贴板）。插槽归属按提供器形状判定（见 `src/capabilities/slots.ts`），插件无需额外注册标记。

- 插件来源：`capabilities.plugins` 中的 JS 模块（导出轨迹模型、完整 CapabilityProvider、数组或工厂函数），或 `command` 外部进程（stdin/stdout 每行一条 JSON，按 `id` 匹配，带超时）。
- 轨迹模型只输出带时间间隔的点列，统一执行器负责实际 CDP 输入；模型拿不到页面、Cookie 或文件系统。点数、坐标和间隔都经过校验，模型出错时退回内置贝塞尔轨迹，动作照常完成。
- OCR 插件与 ddddocr worker 同一契约：输入裁剪后的挑战图片，输出文本；答案只用于本地填写。实现了 `vision(op, payload)` 的 JS 提供器还能接手滑块、点选和多帧验证；只会读文字的提供器遇到这几类时转交 AI。
- 运行时通过 `POST /api/settings {"slots": {...}}` 或侧栏切换，选择持久化到 `settingsFile`，切换本身写入审计（`settings.pointer` / `settings.ocr` / `settings.clipboard`）。

使用说明见 [plugins.md](plugins.md)。

## 4. 挑战状态机

```text
detected
  ├─ text_image (still or animated) ─┐
  ├─ slider (hold, reveal, drag) ────┼─> ocr_running
  ├─ click_sequence (ordered clicks) ┘     ├─ challenge gone -> resolved_unverified
  │                                        └─ failed/remain -> ai_recovery_required
  └─ interactive -------------------------> ai_recovery_required
                           ├─ AI resolved -> resolved_unverified
                           ├─ retry within budget -> ai_recovery_required
                           └─ budget exhausted -> human_required
                                                    └─ human_takeover
                                                         └─ origin revalidated -> resolved_unverified
```

- OCR 默认每个挑战一次，AI 默认两次，参数位于配置文件。
- OCR 答案只用于本地填写，审计仅记录长度。
- `resolved_unverified` 只表示挑战阶段结束，业务结果仍需验证。
- 人工接管状态阻止自动读取与动作；origin 变化使检查点失效。
- 完整版本还需挑战实例 ID、页面 generation、账号绑定、幂等键和权威业务结果验证。

### 4.1 什么时候检测（#11）

验证页不一定在 settle 时就已成形：有的站点先返回普通页面，再由脚本把标题改成"百度安全验证"、插入滑块组件，地址不变。因此检测分两档：

| 时机 | 做什么 |
|---|---|
| `navigate` 完成、`act` 完成（settle 之后） | 完整检测（`ChallengeBroker.onSettled`），与以前相同；另外对已有的未结束 job 重新评估（见 4.2） |
| `read`、`snapshot` 开始前，`act` 执行动作之前 | 轻量重检（`recheck`）：一次小的 evaluate 取标题、正文长度、信号词、验证码输入框、挑战组件、iframe 数。与上次看到的不同（`probeKey`：地址、标题、各信号、iframe 数、正文长度按 64 字分档），**且**有挑战迹象或页面上有未结束 job 时，才跑完整检测。页面没变只花这一次小 evaluate |

- 标题也算信号：标题本身就是挑战名（去掉信号词后只剩站点名，如"百度安全验证""安全验证 - 豆瓣""Security check"）。
- 防误报：能本地处理的组件（文字图片、滑块、点选）照旧由页面脚本识别；其余情况要求页面"就是"挑战页而不只是提到它（`challengePage`）：短页面（正文不超过 1000 字）出现信号词，或有可见的挑战组件（captcha、geetest、yidun、nc_、vcode、slide-verify 等容器），或标题是挑战名且正文不超过 5000 字，或有已知挑战 iframe（reCAPTCHA、hCaptcha、Turnstile）。谈论"验证码"的长文章、帮助页不再登记为挑战。
- 主文档几乎没有正文（不超过 200 字）时，iframe 也会被逐个读取（同源、跨源都在 frame 自己的上下文里 evaluate，最多 8 个、各 1.5 s）。
- 本机驾驶舱页面（`server.host:port`）始终跳过。
- 检测到 job 后，`read` / `snapshot` 的结果带 `challenge: {id, kind, status, origin, detail, updatedAt, next}`；页面上 job 未结束时每次都带，本次检查刚结束的 job 带一次。`next` 告诉调用方下一步做什么，调用方不应把这一页当业务数据。
- 先只登记为 `interactive` 的页面（例如只有标题、组件还没画出来），之后重检时认出滑块/点选/文字图片，会改记类型（`challenge.reclassified`）并在本地预算内试一次。

### 4.2 未结束的 job 跟着页面走（#12）

页面上已有未结束的 job（`detected`、`ai_recovery_required`；`human_required` 也按同样规则处理，但这期间自动调用本就被拒）时，再次 `navigate`、`act` settle，或轻量重检发现页面变了，都会用当前页面重新评估这个 job：

- 挑战信号已消失 → `resolved_unverified`，detail 为"The challenge signals are no longer on the page …"（页面上验证信号已消失），业务结果仍需验证；
- 信号仍在 → 保留原 job，更新 `updatedAt` 与 `checkpointUrl`，审计 `challenge.still_present`；
- 标签页已离开 job 的 origin → 旧 job 置 `resolved_unverified`（detail 说明离开到了哪个 origin），随后对新页面照常检测，旧 job 不会挡住新站点；
- 页面一时无法读取（文档切换中）→ 不改动 job。

`human_takeover`（有人正在处理）和 `ocr_running`（本地尝试进行中）期间不重新评估。

### 4.3 interactive 恢复循环与空文档

`interactive` 及本地尝试失败的挑战交给调用方 AI。预期循环：

```text
navigate / read / snapshot 结果里出现 challenge（status = ai_recovery_required）
  └─ 观察：snapshot（必要时 read、screenshot）
       └─ act：点击、拖动（kind: drag）、输入，作用在挑战组件上（iframe 内的 ref 一样可用）
            ├─ act 结束后 job 自动重评：信号消失 -> resolved_unverified，结束
            ├─ 仍在：再观察、再 act；确认已解决 -> challenge {action: "ai_resolved", id}
            └─ 解决不了 -> challenge {action: "ai_failed", id}
                 ├─ 预算内 -> ai_recovery_required（再试）
                 └─ 预算用完 -> human_required（自动读取与动作被拒，等人处理）
```

检测后主文档被清空、验证放进 iframe（`title=""`、正文为空）时：

- `read`：主文档没有正文就读各个 iframe 的正文，每段前面是 `[frame N: 地址]`，结果附 `frames`（编号、地址、名称、正文长度）和 `note`；iframe 也没有正文、或根本没有 iframe 时，`note` 说明页面为空并建议 `wait {"ms": 1000}` 后再读或 `reload`。
- `snapshot`：主文档没有可交互元素，或页面上有未结束的挑战 job 时，同时列出各 iframe 的可交互元素，放在 `Frame N: 地址` 行下；这些 ref 与主文档的 ref 统一编号（不会重名），`refs[ref].frame` 标明所在 iframe，`act` 直接可用。iframe 被移除后，其 ref 按 `STALE_REF`（removed）处理。
- 两者都附 `challenge` 摘要。挑战既不在主文档也不在任何 iframe（例如由 canvas 绘制）时，用 `screenshot` 观察，或 `challenge {action: "ai_failed"}` 交给人工。

拖动（#18）：

- `act {"kind": "drag"}` 有三种写法：`ref` → `to`（另一个 ref）；`ref` 加 `dx`/`dy`（像素偏移，滑块常用，如 `{"kind": "drag", "ref": "e7", "dx": 182}`）；`from` → `to` 两个视口坐标点（CSS 像素，从视口左上角算，与 scale 1 的截图一致，适合只画在 canvas 上、没有 ref 的组件）。iframe 内的 ref 一样可用：元素位置统一换算到页面视口坐标。
- 轨迹复用本地滑块求解用的 `HumanDrag`：指针先按当前 pointer 能力移到起点，按下稍停，缓动拖到终点（略过头再回来，路径横向轻微抖动），停一下再松开。经过 pacing、计入 dashboard 的指针路径数，账本记 `drag` 和两端（ref、点或偏移）。
- 起点会滚动到可见；拖动按住期间不能滚动，所以两端都必须在视口内，否则在按下之前就返回 `USAGE`。
- 挑战在 iframe 里时，检测会在那个 iframe 里再跑一遍组件识别（拖动提示 + 滑块手柄、文字图片、按序点击）。验证码提供方的 iframe（地址含 captcha 等）整页都是挑战，手柄不需要周围再出现“验证”字样。识别成 slider 的照常走本地尝试（在 iframe 里找手柄和背景图，截图和鼠标仍在页面坐标）。检测找到的手柄即使是没有名字的 div，也会以 `slider "(challenge slider handle)"` 出现在 snapshot 里，可以直接 `act drag`。
- 腾讯防水墙新版 `captcha.gtimg.com/.../drag_ele.*.html`（混元生成背景、双三角缺口）识别为 slider，但不做本地缺口定位，直接 `ai_recovery_required`，`detail` 写明用 `act drag` 或 `human_start`。

## 5. 溯源模型

每个动作包含：事件 ID、单调序号、时间、会话、页面、动作、脱敏目标、快照 ID/SHA-256、前后 URL/标题、能力清单、耗时、状态和错误。快照与事件分开存储，避免重复正文。

审计用于回答：哪个 agent 在什么时间，基于什么页面证据，调用哪个能力，对哪个元素执行了什么动作，结果如何。审计不用于收集密码、Cookie、OTP 或完整浏览历史。





## 5. v0.15.0 架构与生态演进（0 违规 + 全拆分 + AI 飞轮）

- **依赖门禁零豁免**：`.dependency-cruiser-known-violations.json` 已清空为 `[]`，新增 `src/ecosystem/` 归属 `domain` 层；`capabilities` 严格只依赖 `core` / `audit` / `capabilities`，全仓 `lint:arch` 0 违规。
- **体量门禁收敛**：`BrowserRuntime.ts`、`ChallengeBroker.ts`、`mcp/server.ts#createMcpServer`、`cli/src/waymark_browser/cli.py` 已全部拆分为单文件 ≤ 600 行、单函数 ≤ 80 行的内聚子模块并从 `scripts/size-baseline.json` 移出。
- **9 个可热插拔能力插槽**：在原有 `pointer` / `keyboard` / `pacing` / `idle` / `ocr` / `clipboard` 基础上新增 `discriminator.content`、`discriminator.risk`、`policy.browser` 三个本地小模型/启发式槽位（支持 ESM `.mjs` 与 JSON-line 外部进程及超时自动降级）。
- **双轨插件运行时与熔断飞轮**：`src/ecosystem/PluginRuntime.ts` 强制 `read` 轨路由至匿名隔离池并禁止写操作、`write` 轨路由至持久化账号并受小时写频上限、对数正态驻留、`discriminator.content` 预检与 `CircuitBreaker` 自动熔断保护；`TraceExporter.ts` 将脱敏后的审计与快照轨迹导出为标准化 SFT / DPO JSONL 数据集。
