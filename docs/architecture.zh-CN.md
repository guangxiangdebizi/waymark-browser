# 技术架构

[English](architecture.md)

## 1. 模块边界

| 层 | 目标目录 | 职责 | 可依赖的下层 |
|---|---|---|---|
| L0 core | `src/core/` | 公用类型、错误、配置加载与归一化、选项类型、i18n、纯工具函数和跨层接口 | 无；可用 Node 标准库和第三方包 |
| L1 audit | `src/audit/` | 审计日志与调用方身份 | core |
| L2 capabilities | `src/capabilities/`、`src/sync/storage/` | 能力提供器、注册表和插件；同步用的存储 | core、audit |
| L3 browser | `src/browser/` | 浏览器引擎：会话、标签页、动作、感知和下载。它是通道 `browser.cdp`；桌面通道以后放在与它并列的 `desktop` 目录，两边互不引用 | L0–L2 |
| L4 domain | `src/tasks/`、`src/challenge/`、`src/insights/`、`src/sync/`、`src/channels/` | 任务、人工协作、挑战状态机和统计；通道注册表和选择规则（见 [channels.zh-CN.md](channels.zh-CN.md)）；多台电脑之间同步账号（浏览器层只通过 `src/core/syncPorts.ts` 的接口用到它） | L0–L3 |
| L5 adapters | `src/mcp/`、`src/http/`、`src/web/` | MCP 工具、HTTP 路由和 HTML 渲染 | L0–L4 |
| L6 entry | `src/index.ts`、`src/app/` | 启动装配和 Electron 主进程 | L0–L5；不得直接引用 `web` |

> **2026-12-27 · 0.40.2** — 领域层还包括 `src/schedules/` 和 `src/ecosystem/`。实际分层见 `.dependency-cruiser.cjs`。下文 `ab84a6d` 的统计仅对应那次提交。

### 新代码放哪

- 按职责选目录。选项类型、配置归一化和跨层接口放在 `core`。能力提供器需要页面时，通过 `core` 定义的窄接口接收所需操作。
- 业务状态与规则放在 `domain`；MCP 或 HTTP 参数转换放在对应适配器；HTML 渲染放在 `web`；进程启动和装配放在 `entry`。
- 查看和操作一类新的东西（桌面窗口、手机），加一条通道，不在使用处写 `if (desktop)`。`src/core/channel.ts` 是通道之间的约定，只放类型（`lint:arch` 的 `types-only` 检查）。MCP 的 `act`、`snapshot`、`screenshot` 经 `src/channels/Channels.ts` 发出；引擎提供器挂在 `browser.cdp` 下面，不是另一张表。
- 要在页面里读东西，用 `src/browser/perception/isolatedTarget.ts` 的 `evalInIsolatedWorld`，不要自己开 DevTools 会话。它走 `src/browser/protocol/framePool.ts`：每个标签页一路会话、每个文档一个隔离世界，一次读取只有一条 `Runtime.evaluate`；导航、iframe 换进程、上下文编号被新进程重用都由会话池处理，脚本不会落到页面自己的世界里。会话不启用任何域、不设任何模拟值，标签页一分钟没人看就断开，不影响持有身份的那路会话。协议逻辑写在 `src/core/cdpPort.ts` 的窄接口上，用 `tests/helpers/FakeCdpPort.ts` 离线测试。
- 迁移前，根目录的 `types.ts`、`errors.ts`、`config.ts`、`i18n.ts`、`profiles.ts`、`platform.ts` 归入 `core`；`server.ts` 归入 `http`。

- 操作系统之间的差异放在 `src/core/platform/`：一个 `HostPlatform` 接口，`win32.ts`、`darwin.ts`、`linux.ts` 各实现一份，用 `src/platform.ts` 导出的 `host` 调用。目前有编辑快捷键的修饰键、进程的启动时间和命令、结束进程树。新增的差异加成员，不在使用处再写 `process.platform` 分支。`describeProcess` 在 Windows 上要启动一次 PowerShell，只在锁文件里的进程号仍有程序占用时调用。

### 强制规则

1. **依赖规则**（`npm run lint:arch`）：禁止向上依赖和循环依赖。同层可以引用，但只有 `http` 可以引用 `web`；`capabilities` 禁止引用 `browser`。纯类型引用同样受检查。修复旧违规后，用 `npx depcruise --config .dependency-cruiser.cjs --baseline --baseline-mode shrink-only src` 缩减基线。
2. **体量规则**（`npm run lint:size`）：`src/` 中的 TypeScript 文件和 `cli/src/` 中的 Python 文件按职责拆分，行数只是信号：超过 800 行会被点名，超过 1000 行不通过；TypeScript 函数体最多 80 行。现有超标项不得增加行数。超标项缩短后降低基线值；达标或删除后移除基线条目。
3. **状态门禁**（`npm run lint:arch` 的 AST 部分，`scripts/state-gates.mjs`）：设置文件只经 `src/core/secrets/` 写入（`no-plaintext-secret-write`），其中的代理登录和订阅地址先换成引用；SQLite 只由 `SQLITE_STORES` 列出的存储模块打开（`no-raw-sqlite-outside-stores`），每个都在 `src/core/state/registry.ts` 里有条目。
4. **合约测试**：`tests/contract_profile_ssot.test.ts`（账号字段表里的每个字段走完创建、修改、复制、删除到回收站、还原、导出、导入），`tests/contract_release_docs.test.ts`（MCP 服务和锁文件的版本、README 的 MCP 工具表、文档里反引号中的仓库路径），`tests/contract_state_gates.test.ts`。此前已有：`tests/access_policy.test.ts`（每个路由和工具都有策略），`tests/npm_launcher.test.ts`（三处版本号），`tests/page_target.test.ts`（错误码与 CLI 退出码），`tests/state_upgrade.test.ts`（源码里出现的每个状态文件名都在注册表里）。
5. **不占住主线程**：所有请求由同一个线程回答，读、写、删整个文件夹或整本账的活不能在它上面同步做。这样的活放进单独的线程（`src/core/thread.ts` 的 `inThread`，删文件夹用 `src/core/files.ts` 的 `removeTree`），或用 `node:fs/promises` 分批做；要数很久的数字用 `src/core/lastCount.ts`：先给上一次的数字和时间，再在后台重新数。`tests/issue_262_regression.test.ts` 会拒绝新的同步遍历，允许的都在 `tests/fixtures/mainThread.ts` 里写明理由。

### 现状（`ab84a6d`）

在仓库根目录运行 `node scripts/archscan.mjs`。扫描统计 64 个 TypeScript 源文件、12,029 行，各层行数为 core 620、audit 596、capabilities 418、browser 4,854、domain 2,276、adapters 1,785、entry 1,480。最大文件为 `src/browser/BrowserRuntime.ts`（2,547 行）。

5 个函数体达到 150 行：`startServer`（317）、`createMcpServer`（279）、`BrowserRuntime.capture`（209）、`attachTaskApi`（205）、`computeInsights`（153）。依赖图有两组环：由 `types.ts` 和 `config.ts` 等 8 个文件组成的一组，以及 `server.ts` 和 `tasks/api.ts` 组成的一组。`capabilities → browser` 有 7 条引用，`browser → capabilities` 有 8 条。

### 1.1 页面不回答的时候

标签页要了下一个文档、站点还没回答的这段时间，Chrome 扣住发给旧页面的所有 DevTools 命令：脚本、DOM、框架树都没有回音，换多少个会话都一样；输入、截图和打开别的地址照常（Chrome 159 实测）。Playwright 对脚本不设时限，会一直等下去。

- `src/browser/session/nextDocument.ts` 记住每个标签页在等哪个文档、从什么时候起。别处不用再猜页面为什么不回答。
- `src/browser/session/answering.ts` 的 `Answering` 把时限放在整段工作外面，而不是放在每一条脚本上：下一个文档没有按时来、页面 15 秒（三倍 `actionTimeoutMs`）没有任何回音、浏览器没了、调用结束，都会立即结束这段工作。`act` 和所有看页面的调用（`looking.ts`）都在里面运行，所以新加的脚本不用自己设时限。仍挂着的部分没有人等，写账本和改状态之前要先过 `watch.check()`。
- 输入已经发出而页面不再回答时，`act` 返回 `ok: true`、`outcome: "unknown"`、`dispatched: "all"`、`waitingFor {url, ms}`；带 `expect` 的另有没通过的 `expect`，`batch` 停在这一步。还没发出就等不到页面的，返回 `TIMEOUT` 和 `dispatched: "none"`。
- 等多久：没有 `expect` 时，下一个文档和其他动作一样有 `actionTimeoutMs`（5 秒）；带 `expect` 时是 2 秒加 `expect.timeoutMs`，因为调用方已经说明了愿意等多久。`wait` 和 `evaluate` 有自己的时限，不受此限。
- 调用一结束，标签页就放开：文件选择器的监听、输入的次序和占用都不等挂着的脚本。

## 2. 动作数据流

1. `snapshot` 为可见交互元素分配短期 `ref`，保存快照文本、元素语义和 SHA-256。
   - 一个 `ref` 只指一个 DOM 节点，永不改指。编号由运行时按标签页发放，只增不减，跨导航、iframe 和重载都不重来；每个文档用 `WeakMap` 记住自己的节点对应哪个编号。
   - 编号和节点的对应表放在每个文档的隔离世界里（`src/browser/perception/refWorld.ts`）：页面上不写任何属性，也没有任何全局名。快照、安全闸的核对和执行器的定位用同一张表，克隆的节点、页面回填的旧标记不在表里；原节点没了就返回 `STALE_REF`。这个世界就是 Playwright 自己定位元素用的那个，经一个内容脚本选择器引擎进入，所以每个新连接的浏览器上下文要先调用 `openRefWorld`。Firefox 走同一条路。
   - 打开着的对话框排在最前（`openDialogs.ts`）：自称对话框、有面积、在画它的位置点得到的才算，被别的盖住的不算；里面的 iframe 跟着它走。`scope: "viewport"` 只列屏幕上的，`maxElements` 限个数，先给对话框、再给屏幕上的、再给其余；`leftOut` 说清少了什么，用它的 `rest` 可以接着取同一份快照，不再看一次页面。每次采集总是完整的，差异、循环保护和账本都以完整的为准（`snapshotView.ts`）。
   - 空闲访问回来时页面若已重建，旧 `ref` 作废，不会按路径盖到新元素上。运行时重启后接管旧标签页，会从文档里存的最后一个编号往下发（`refRegistry.ts`）。
   - 交互元素先按自身声明认定：HTML 控件、ARIA 控件 role、可编辑区域（`contenteditable` 不论写没写值）。没有声明的 `div`/`span` 按结构认定：自己挂了按下类事件监听（经 CDP 读取）、可用 Tab 聚焦，或光标在它身上变成手形且命中测试确认点得到。嵌套时取最内层有证据的元素；面板统一监听的列表按行列出；整页的委托监听和遮罩不算。规则不看文字、类名或站点，这些元素的 role 显示为 `clickable`。代码在 `src/browser/perception/clickables.ts` 和 `clickListeners.ts`。
   - 开放的 Shadow DOM 是页面的一部分：快照、`read`/`grep`、文字和选择器查询、安全闸、上传都穿过它，动作一侧的检查也一样：`expect` 的文字和选择器、`act select` 找选项（选项列表可以在另一个 shadow root 里）、`readyWhen: {readable: true}`、循环保护比较的页面文字，按页面上看到的结构（插槽、宿主）取名和判断包含关系。选择器在文档和每个 shadow root 内各自匹配，一条选择器不能跨过边界。封闭的 shadow root 读不到。遍历代码只有一份，在 `src/browser/perception/deepDom.ts`。
   - 一个元素看不看得见，按它实际排版所在的盒子判断，不只看父元素：`fixed`、`absolute` 的菜单和顶层元素不受中间那些裁剪框限制；自己没有盒子的控件，位置就是它里面内容的位置。快照、查询和落点都由 `src/browser/perception/visibility.ts` 一处判断。
   - 同一个上传框里的多个隐藏文件输入框标出次序和各自独有的标识，如 `(upload: 上传封面; 2 of 2: replace)`、`folder`。按查询上传时先比较各输入框的 `accept` 与文件类型，合适的只有一个就用它，并列才返回 `AMBIGUOUS_TARGET`；`nth` 仍按全部匹配项计数。上传路径白名单在这之前检查。
   - 没有 CDP 的引擎（Firefox）读不到监听器，只剩光标、`tabindex` 和 `onclick` 属性三种证据。
   - 一条验证码分成几个单字格时，一次 `type` 或 `fill` 就能填完：当前格已满，页面因为这次按键把焦点移到同一组里紧跟着的空格，输入就跟过去；其他原因引起的焦点移动照旧拉回来。哪些格属于一组只看上限、大小和位置（`src/browser/perception/splitFields.ts`），格里的内容按密文处理，快照、结果和账本都不写。
   - 标签怎么称呼控件只有一处回答（`src/browser/perception/labelText.ts`）：快照、按名称查找、`read` 取字段和安全闸用同一段代码。标签把控件包在里面时，控件自己的选项和内容不算名称；标签里的另一个下拉框只算选中的那一项；另一个文本框里填的内容不算，因为名称会写进账本，而账本从不记录填写的值。没有渲染出来的文字不进名称，各占一块的文字之间用空格隔开。
   - 要点复选框、单选框、开关或标签时，依次点控件本身、替它画出来的方框、标签里不属于别的东西的部分。标签里的链接、按钮和别的输入框会自己吃掉点击，单独成一个元素的文字也可能是脚本做的链接（`src/browser/perception/aimPoint.ts` 的 `placesOf`）。没有这样的地方就不点，回复说明那里是什么。
   - 填一个字段的方式只由字段的种类决定，与怎么指到它无关：`ref`、选择器、角色加名称、当前焦点、`batch` 和存下来的脚本，都走 `src/browser/actions/fillField.ts`；一个元素代表哪个字段、属于哪一种，只由 `src/browser/perception/fieldKind.ts` 回答。日期、时间、颜色和滑块整个设值，字段不收的值在发出任何输入之前就拒绝，并说明该怎么写。
   - 可编辑区域显示为 `textbox … empty` 或 `filled value="…"`；正文只给调用方看，账本只记 `filled`。
   - 每行还写明人看得到的状态：`checked`、`mixed`、`unchecked`、`selected`、`current`、`pressed`、`disabled`、`read-only`、`invalid`，滑块的范围，多选列表的全部已选项。自定义下拉框显示的是它的值，不是键盘正停在的那一项。
   - 同一角色、同一名称的控件（如每行的 `Delete` 按钮），隔离世界另外记着调用方上次看到页面时那一行写了什么（`src/browser/perception/rowContext.ts`）。页面把别的数据放进了这一行时，按 `ref` 操作返回 `TARGET_DRIFT`，`expected` 和 `actual` 说明原来是谁、现在是谁；只提醒一次，再发一次就是认定现在这一行。动作结果里的变化不算调用方重新看过，完整快照才算。
2. `act` 只接收 `ref` 与语义参数；填写值和 OCR 答案不进入审计正文。

   > **2026-12-27 · 0.40.2** — `src/mcp/tools/actions.ts` 中的 `act` 还支持按查询和坐标指定目标，适用动作见下文。

3. 执行器根据配置选择指针或剪贴板能力，浏览器本地完成轨迹、输入与等待。
4. 成功/失败事件关联 `basisSnapshotId`、哈希、动作前后 URL、能力版本和耗时。
   - 输入谨慎程度由 `policy.input` 插槽按结构信号定，代码在 `src/capabilities/providers/InputPolicy.ts`，是一个纯函数：本机页面（回环地址、`*.test`、`about:`、`file:`）干脆利落，其余一律按真人节奏，登录、付款、授权、挑战未完或站点近期推拒过的档案再多停一次。认不出的公网站点永远不会走快档。`browser.inputRules` 可以按源改，例如在本机跑检测页时设为 `standard_web`。
   - 点击在页面里引出的事，先于同一动作的下一个输入发生（`src/browser/input/pageTurn.ts`）。输入框常在定时器里全选原文，编辑器常在下一帧才打开，点击后立刻打字或粘贴会落在另一个状态上。`sendClick` 记下点过哪一页，`noteSending`（每个输入之前都要 `await`）和构建输入会话之前先让有焦点的文档走完一轮：一个定时器、一帧、再一个定时器，最多 400 毫秒。页面忙得更久就照常继续。这不是演给人看的停顿，`pacing.off` 也不去掉它；只点击的动作不付这个时间。
   - 输入之后只等一次（`src/browser/actions/settle.ts`）：DOM 安静，且从输入起至少过了 `settleMs`；这次输入引出的请求还没回来时才多等；下一个页面迟迟不来时怎么办，见 1.1。文件选择器在这段时间和后面的读取期间一直有人接；之后 5 秒内（浏览器承认这次点击的时间）才弹出的也接，记在这个标签页上，下一次回复给 `fileChooserOpen`，不带目标的 `upload` 可以直接用它（`src/browser/media/Uploads.ts`）。`showSaveFilePicker` / `showOpenFilePicker` 弹的是系统窗口，程序填不了，按“取消”回答并在 `fileWindow` 里说明，不会留下一个挡住浏览器关闭的窗口。
   - 只有电脑上的程序才打得开的链接（`mailto:`、`intent:` 这类）在回复里写成 `appLink`，AI 点了也不会启动任何程序。桌面窗口从 `src/core/appAddress.ts` 得知这一下是 AI 按的；Chrome 和 Edge 自己的询问框由 `src/browser/session/appLinks.ts` 拦在前面。见 [input-port.md](input-port.md#links-that-need-an-app)（英文）。
   - 网页自己存的文件都进下载列表（`src/browser/session/PageDownloads.ts`）。系统浏览器里由 Playwright 收文件，但浏览器说“开始下载”可能早于它认识那个 iframe，那样文件会丢；CDP 代理因此把这句话扣到 `Page.downloadWillBegin` 之后再放行（`src/browser/engine/downloadOrder.ts`）。桌面窗口里由外壳的 `will-download` 收（`src/app/tabDownloads.ts`），同一个存储、同一份记录。有人正看着那个标签页时，窗口在页面角上说一声（`src/app/savedFiles.ts`）。控制台的下载列表走 `src/http/downloadsApi.ts`；谁能看到哪些文件只在 `PageDownloads` 里判断，工具和控制台都经过它。
   - 两次调用之间，动作打开的东西保持打开（`src/browser/idle/openedLayers.ts`）。菜单常在指针或焦点离开时关闭，而空闲动作会移动指针。动作之后的下一次观察里，浮在页面上、且里面每个可见元素都是动作之后才出现的那一层，算“动作打开的”；它还在时空闲动作不动。没有观察过之前也不动。整页截图会让网页收到 `resize`，这时只截可见部分并在 `note` 里说明。
5. 页面稳定后触发挑战检测；挑战任务异步返回，不以长阻塞 MCP 调用等待人工。

## 3. 能力提供器 SDK

> **2026-12-27 · 0.40.2** — 原接口只列出一部分类型。`src/core/options.ts` 还定义了 `discriminator`、`policy`、`notification`、`storage` 和可选的 `close()`。全部 15 个插槽见 `src/capabilities/slots.ts`。轨迹模型接收的参数有限，但本地插件代码可以访问文件系统，请只安装可信插件。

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
- `challenge.ocr.ddddocr`：常驻独立 Python 进程，本地识别，固定输入大小和超时；模型懒加载并复用，避免每次请求重复冷启动。除了读一张图（`classification`），还提供 `vision(op)`：`classify_frames`（多帧合成一帧再读）、`reveal`（按下前后差分出拼图块和缺口）、`slide_match`（独立拼图块图片的经典滑块：调用方说明拼图块现在在哪里，返回它应当盖住的方框）、`click_plan`（按顺序点选：提示可以是 DOM 文字、静态图或轮播，`detection` 找候选、逐个识别，检测漏掉的用图形搜索补）。OpenCV 和检测模型在发现滑块/点选时才加载，指针移向组件的同时在后台就绪。

### 能力插槽与插件（已实现）

自动化层按插槽组织：`pointer`（鼠标轨迹）、`ocr`（验证码识别）、`clipboard`（剪贴板）。插槽归属按提供器形状判定（见 `src/capabilities/slots.ts`），插件无需额外注册标记。

- 插件来源：`capabilities.plugins` 中的 JS 模块（导出轨迹模型、完整 CapabilityProvider、数组或工厂函数），或 `command` 外部进程（stdin/stdout 每行一条 JSON，按 `id` 匹配，带超时）。
- 轨迹模型只输出带时间间隔的点列，执行器负责实际输入（鼠标和键盘、手指、真人接管各一个，见 [input-port.md](input-port.md)）；模型拿不到页面、Cookie 或文件系统。点数、坐标和间隔都经过校验，模型出错时退回内置贝塞尔轨迹，动作照常完成。
- OCR 插件与 ddddocr worker 同一契约：输入裁剪后的挑战图片，输出文本；答案只用于本地填写。实现了 `vision(op, payload)` 的 JS 提供器还能接手滑块、点选和多帧验证；只会读文字的提供器遇到这几类时转交 AI。
- 运行时通过 `POST /api/settings {"slots": {...}}` 或侧栏切换，选择持久化到 `settingsFile`，切换本身写入审计（`settings.pointer` / `settings.ocr` / `settings.clipboard`）。

使用说明见 [plugins.md](plugins.md)。

## 4. 挑战状态机

> **2026-12-27 · 0.40.2** — `src/challenge/ChallengeBroker.ts` 已分配挑战任务 ID，还可识别 `interstitial`。这类任务停在 `detected`，可用 `wait {challenge:"passed"}` 被动等待，再核实业务结果。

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

### 4.1 什么时候检测

验证页不一定在 settle 时就已成形：有的站点先返回普通页面，再由脚本把标题改成"百度安全验证"、插入滑块组件，地址不变。因此检测分两档：

| 时机 | 做什么 |
|---|---|
| `navigate` 完成、`act` 完成（settle 之后） | 完整检测（`ChallengeBroker.onSettled`），与以前相同；另外对已有的未结束 job 重新评估（见 4.2） |
| `read`、`snapshot` 开始前，`act` 执行动作之前 | 轻量重检（`recheck`）：一次小的 evaluate 取标题、正文长度、信号词、验证码输入框、挑战组件、iframe 数。与上次看到的不同（`probeKey`：地址、标题、各信号、iframe 数、正文长度按 64 字分档），**且**有挑战迹象、有看得见的 iframe 或页面上有未结束 job 时，才跑完整检测。页面没变只花这一次小 evaluate，每个看得见的 iframe 再各花一次 |

- 标题也算信号：标题本身就是挑战名（去掉信号词后只剩站点名，如"百度安全验证""安全验证 - 豆瓣""Security check"）。
- 文字只说明该找什么，能操作或能看的东西才算验证（#437）。`src/challenge/checkParts.js` 按用途找出组成部分，页面和开放的 shadow root 里都找：沿图片移动的滑轨起点上有一个把手；一张图配上填写所见内容的格子或输入框；一个要勾选的方框；一组要从中挑选的图；一张要按顺序点击的图。文字只用来确认（`src/challenge/words.ts`，按语言分列）。表单不会因为页面提到什么就不再是表单：一次性验证码上方写着“安全验证”，或附一句受 CAPTCHA 保护，都不建 job；表单旁边真有组件才建。
- 防误报：能本地处理的组件（文字图片、滑块、点选）照旧由页面脚本识别；其余情况要求页面"就是"挑战页而不只是提到它（`challengePage`）：短页面（正文不超过 1000 字）出现信号词、又没有别的东西要填，或有可见的挑战组件（captcha、geetest、yidun、nc_、vcode、slide-verify 等容器），或标题是挑战名且正文不超过 5000 字，或有已知挑战 iframe（reCAPTCHA、hCaptcha、Turnstile）。谈论"验证码"的长文章、帮助页不再登记为挑战。
- 证据必须看得见、能作答（`src/challenge/surface.ts`）：人滚动也看不到的元素不算（收起的 `<details>`、放在页面左侧或上方之外的表单、被 `clip`/`clip-path` 裁掉的内容）；验证码图片旁边（同一表单，或三行以内）要有输入框，图标大小的方图、`data:` 地址里碰巧出现的字母不算；没有名字的 canvas 要和输入框差不多高，图表和签名板不算；名字里带 captcha 的容器里要有图或可操作的东西，只有一行声明不算；已知验证 iframe 由它自己的内容决定，后台运行的角标不算；链接文字里的“验证码”说的是另一页，不算。本地识别先按同一规则看一眼元素还在不在，不在就结束这次尝试，不会等 30 秒。测试：`tests/challenge_lookalikes.test.ts`。
- 让访客等待的页面按标题或大标题认（各语言写法见 `words.ts`），条件是没有要填的东西，并且页面几乎是空的，或写明正在检查访客。正在打印船票的页面不算验证。
- 看得见的 iframe 都会问，最多 12 个，已知验证厂商的排在前面，不管外层页面写了什么（`src/challenge/widgetDetector.ts`）。旁边有其他内容时，iframe 里要真有验证组件，或明确要求验证；外层几乎没有正文（不超过 200 字）时，iframe 的文字等同于页面的文字。仅凭提供方地址不能判定有挑战。外层只是提到、表单在 iframe 里的，不算验证。
- 第一次看一个页面时要弄清哪些 iframe 看得见，每个要好几次往返。之后一直沿用，直到页面报告看得见的 iframe 变了，或有 iframe 增减；上次没找到验证、内容计数也没变的 iframe 不再重读。iframe 第一次回答有 1.5 秒；没回答过的，以后每次只等 0.3 秒，所以它只拖慢一次，不会每次都拖。测试：`tests/issue_437_regression.test.ts`。

- 本机驾驶舱页面（`server.host:port`）始终跳过。
- 检测到 job 后，`read` / `snapshot` 的结果带 `challenge: {id, kind, status, origin, detail, updatedAt, next}`；页面上 job 未结束时每次都带，本次检查刚结束的 job 带一次。`next` 告诉调用方下一步做什么，调用方不应把这一页当业务数据。
- 先只登记为 `interactive` 的页面（例如只有标题、组件还没画出来），之后重检时认出滑块/点选/文字图片，会改记类型（`challenge.reclassified`）并在本地预算内试一次。
- `interactive` 只表示“到这一刻为止没有认出组件”。iframe 里后画出来的组件不会改变顶层文档，所以这类未结案的记录每次重检还会比较各 iframe 已画出的内容（元素数、可见方块数、文字长度，`src/challenge/renderState.ts`），有变化就完整重检；某个 iframe 没有及时回答时，下次一定重检。正在等人处理的记录只改记类型，不自动尝试。

### 4.2 未结束的 job 跟着页面走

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

看得见的子 iframe 是页面的一部分：至少 40×40，在自己的文档和外层每个文档里都可见、没有移出页面。`snapshot` 和 `read`/`grep` 总是带上它们，最多 10 个；0×0 或隐藏的风控 iframe 不算。`frame` 编号按全部子 iframe 计，与 `act {frame}` 一致。没应答的 iframe（1 秒）和超出数量的会在 `note` 里说明，不拖住其余部分。没应答的 iframe 里有什么就是不知道：`noText` 不算通过，差异里不说它的内容被移除，它的 ref 也保留。`outcome` 判断 `empty`/`media_only` 时计入 iframe 的正文，登录墙、下架等仍只看主文档。代码在 `src/browser/perception/shownFrames.ts`。

检测后主文档被清空、验证放进 iframe（`title=""`、正文为空）时：

- `read`：主文档没有正文就读各个 iframe（包括看不见的）的正文，每段前面是 `[frame N: 地址]`，结果附 `frames`（编号、地址、名称、正文长度）和 `note`；iframe 也没有正文、或根本没有 iframe 时，`note` 说明页面为空并建议 `wait {"ms": 1000}` 后再读或 `reload`。
- `snapshot`：主文档没有可交互元素，或页面上有未结束的挑战 job 时，连看不见的 iframe 也列出可交互元素，放在 `Frame N: 地址` 行下；这些 ref 与主文档的 ref 统一编号（不会重名），`refs[ref].frame` 标明所在 iframe，`act` 直接可用。iframe 被移除后，其 ref 按 `STALE_REF`（removed）处理。
- 两者都附 `challenge` 摘要。挑战既不在主文档也不在任何 iframe（例如由 canvas 绘制）时，用 `screenshot` 观察，或 `challenge {action: "ai_failed"}` 交给人工。

目标、落点与滚动：

- 文字查询（`text`，不带 `selector`）只算真正承载文字的最内层元素，不论它是什么标签：外层包裹容器不参与竞争；文字在按钮、链接或带控件 role 的元素里时，目标是这个控件；`label` 代表它的输入框；标题、单元格这类纯文字和控件同名时，指的是控件。互相独立的同名元素仍返回 `AMBIGUOUS_TARGET`。规则在 `src/browser/perception/targetPool.ts`，执行器和安全闸用同一份。
- 快照里列出的名字都能用来找到那个元素。快照还会按图标、图片和旁边的文字取名，并且知道谁挂了点击监听，这些靠文字查不出来。所以每次采集在存 `ref` 的那个世界里留下一份“照原样再看一遍”的函数（`registry.look`，不持有任何元素）；普通查找没有结果，或同一段文字出现在几处时，用它按现在的页面重新取名再比对。两份查找都没有结果才返回 `TARGET_NOT_FOUND`。
- 同一个名称既对上看得见的、又对上收起来的（如小屏菜单），指看得见的那个。
- `click`/`hover` 默认点在目标中央附近（偏离不超过 16 px，并确认命中目标）。`offset {x, y}`（别名 `position`）从目标左上角算，精确落点；`at {x, y}` 是视口坐标，不带目标。这两种落点由安全闸评估该点上的元素，移动指针前再核对一次；落在 iframe 里时无法评估，返回 `USAGE`，改用 iframe 内元素的 ref。
- 盖在目标上面的东西不会被当成目标点下去：先找目标露出来的部分，再把它滚到窗口中间；仍被盖住就返回 `TARGET_DRIFT`（`reason: "occluded"`）并说明是什么盖住了它。铺满卡片的链接算作卡片里的文字，透明的输入框算作它下面的样子（`src/browser/perception/hitTest.ts` 的 `TAKES_SOURCE`）。指针到达后再看一次，目标挪走了就跟过去，最多四次。`ref`、查询、iframe、下拉选项和上传按钮都按这一条。
- 按键、文字和粘贴只进指定的元素，否则哪里都不进：只读、停用或不能获得焦点的，输入前就报错；点击后由页面转交焦点的那个输入框算数。只有开头结尾都在、中间丢了字母或数字时才重新输入；变空的框可能已经发出、变成标签，或者交给了自己绘制文字的编辑器。
- `select` 先比完整名称，再比选项里单独的一段文字、整词、词的开头；同一档有几个就返回 `AMBIGUOUS_TARGET`。只用属于这个控件的列表，在它自己的 frame 里找；只渲染可见行的列表先走完一遍，才接受部分匹配。选中的名称与要求的不同时，`outcomeNote` 写明选了哪一项。
- `click` 的 `button: "right"` 打开页面自己的右键菜单，默认 `left`。目标可以是 ref、查询或视口坐标，`batch` 步骤一样；安全闸照常评估，dry-run、账本和确认提示都写明右键。菜单出现后用 `snapshot` 查看，选菜单项是另一次点击，另行评估。指针提供器没有声明该按键时返回 `UNSUPPORTED`，不会改成左键。桌面窗口在 agent 右击期间不弹出给人用的原生菜单。
- `scroll` 有 `dx`/`dy` 时按像素滚动（可为负），否则按 `direction` 和 `amount`。带 `ref` 或查询时滚动该元素、它里面的滚动区，或它所在的滚动容器，结果的 `scrolled` 是实际移动的像素；到头时为 0，不会带动后面的页面。不带目标时滚轮作用在指针所在处，`scrolled` 是那里的滚动容器（含 shadow root 和 iframe 内的）与页面合计移动的像素。循环保护把不为 0 的 `scrolled` 算作进展，来回滚动时也比较容器停在哪里。
- `act`、`batch` 步骤和保存脚本时，不认识的参数返回 `USAGE`，不执行。以前保存的脚本照常运行，没用到的字段列在 `ignoredFields`。

回复与时限：

- 从页面取字段用 `read {each, fields}`，不要写 `evaluate` 脚本。`perception/extractSpec.ts` 是请求、布局签名和去重（纯函数），`extractScript.ts` 在 ref 所在的隔离世界里读一次，`Extraction.ts` 负责滚动、停止条件和 `LAYOUT_CHANGED`。滚动走 `act`，因此同样受安全模式约束并记入账本。
- 只渲染可见部分的长列表、在线文档、双向虚拟表格和信息流用 `read {whole: true}` 读完，带不带 `fields` 都行。`walkThrough.ts` 找到要滚的容器、逐屏走到底、最后放回原处；`scrollScripts.ts` 是页面里的脚本，按阅读顺序给出每行文字和它的位置，只读，唯一的改动是设滚动位置；`weave.ts` 把前后两屏拼起来，纯函数：一行由文字加位置认定，不看元素（元素会换给别的行用），所以内容相同的行一行不少；`bands.ts` 决定下一步滚到哪、这一屏画完没有、左右几屏怎么并成一行。结束条件是内容静止且没有未返回的请求，不是步数。滚动不走滚轮：已在本机的内容按页面绘制速度走，某一步让页面向服务器要了数据，下一步才按 `pacing` 插槽等待。每一步之前都重查 `writeGuard`，人接管后不再动页面。
- 提取可以用 `read {as}` 按名字存进站点包：`src/ecosystem/plaza/extractions.ts`，每个网站一个 `own.<host>` 包，只有选择器，没有值。
- `evaluate` 的 `scriptClass` 由 `perception/scriptClass.ts` 的规则表判定，只看脚本用到的 Web 平台接口，只用于统计，不作安全判断。
- 回复有多长由 `src/mcp/replyBudget.ts` 一处决定：`core`、`extended` 每次回复最多 24,000 字符，`full` 不限。快照按重要性排好再截（`perception/snapshotView.ts`），其他回复截最长的列表或文本；截掉的写进 `leftOut`，`rest` 句柄取下一段。新工具不用自己截断，也不要静默丢内容。

  > **2026-12-27 · 0.40.2** — 连接可以调整回复上限。单次调用的 `detail: "brief"` 最多返回 6,000 字符，`detail: "full"` 解除上限。页面正文用 `nextOffset` 续读。

- `act`、`batch` 的 `changes: false` 表示动作之后不再为 `changes` 重新捕获页面，也不给元素编 ref；回复里没有 `changes`。整个连接的默认值用 MCP 地址的 `?changes=off` 或请求头 `X-Waymark-Changes: off` 设定，单次调用可以改回。循环保护照常工作：此时它比较控件状态（名称、值、勾选、展开等）的哈希，只读，值不离开页面。
- `act`、`batch`、`wait`、`navigate` 接受 `deadlineMs`（从现在起的毫秒数）或 `deadlineAt`（1970 年以来的毫秒数），二选一。调用里每个等待和 Playwright 操作都取“运行时上限”和“剩余时间”中较小的一个；到点后不再发出任何输入。
- 到点返回 `TIMEOUT`，`deadline: true`，`dispatched` 说明发出了多少：`none` 什么都没发，`part` 发了一部分（`clicks`、`fieldsDone` 是已完成的数量），`all` 已全部发出、只是后面的观察被截断，`unknown` 正在发出而没有回应。`batch` 仍返回逐步结果，停在到点的那一步，后面的步骤不执行，`stopOnFailure: false` 也一样。
- 动作发出一部分后因别的原因失败，也带 `dispatched`、`clicks`、`fieldsDone`；没有 `dispatched` 就是什么都没发出。
- `navigate` 到点时：地址还没提交就停止加载并返回 `committed: false`，不计入出口健康；已提交但仍在加载则返回 `committed: true`。代码在 `src/core/deadline.ts` 和 `src/browser/session/dispatchLog.ts`。

拖动：

- `act {"kind": "drag"}` 有三种写法：`ref` → `to`（另一个 ref）；`ref` 加 `dx`/`dy`（像素偏移，滑块常用，如 `{"kind": "drag", "ref": "e7", "dx": 182}`）；`from` → `to` 两个视口坐标点（CSS 像素，从视口左上角算，与 scale 1 的截图一致，适合只画在 canvas 上、没有 ref 的组件）。iframe 内的 ref 一样可用：元素位置统一换算到页面视口坐标。
- 轨迹复用本地滑块求解用的 `HumanDrag`：指针先按当前 pointer 能力移到起点，按下稍停，缓动拖到终点（略过头再回来，路径横向轻微抖动），停一下再松开。经过 pacing、计入 dashboard 的指针路径数，账本记 `drag` 和两端（ref、点或偏移）。
- 起点会滚动到可见；拖动按住期间不能滚动，所以两端都必须在视口内，否则在按下之前就返回 `USAGE`。
- 挑战在 iframe 里时，检测会在那个 iframe 里再跑一遍组件识别（拖动提示 + 滑块手柄、文字图片、按序点击）。验证码提供方的 iframe（地址含 captcha 等）整页都是挑战，手柄不需要周围再出现“验证”字样。识别成 slider 的照常走本地尝试（在 iframe 里找手柄和背景图，截图和鼠标仍在页面坐标）。检测找到的手柄即使是没有名字的 div，也会以 `slider "(challenge slider handle)"` 出现在 snapshot 里，可以直接 `act drag`。
- 腾讯防水墙新版 `captcha.gtimg.com/.../drag_ele.*.html`（混元生成背景、双三角缺口）识别为 slider，但不做本地缺口定位，直接 `ai_recovery_required`，`detail` 写明用 `act drag` 或 `human_start`。

### 页面弹窗

页面的 `alert`、`confirm`、`prompt` 和离开前确认（`beforeunload`）由 `src/browser/dialogs/DialogBroker.ts` 统一处理，所有引擎走同一套规则，桌面端不再弹出系统原生消息框。

| 标签页 | 处理 |
|---|---|
| agent 的标签页、后台标签页、agent 正在操作的标签页 | 立即按 `UNATTENDED_ANSWER` 回答：`alert` 确认，`confirm`/`prompt` 拒绝，`beforeunload` 允许离开。用户放在后台的标签页例外：有未保存内容时留在原页 |
| 用户自己在前台的标签页（含已接管的） | 在标签页上方显示 Waymark 自己的提示框，页面收到用户的回答；切走标签页时按上一行处理 |

- 动作自己引出的弹窗由这次动作负责：`act` 和 `batch` 的步骤可以带 `onDialog: "accept" | "dismiss"`（`prompt` 另带 `promptText`），结果里 `dialogsHandled` 列出回答过的；没带就按上表回答，动作以 `UNEXPECTED_DIALOG` 结束，并说明每个弹窗的类型、文字和给出的回答（一句提示后面常常跟着一个问题），页面照常可用。动作因别的原因失败时，它遇到的弹窗写在下一次结果里。`beforeunload` 不算在内。
- 其余时候弹出的，agent 下一次操作该标签页的结果带 `dialogs`：最近 5 个的 `type`、`message`（最多 200 字）、`answer`（`accepted`/`dismissed`/`closed`）、`by`（`policy`/`user`）和时间，更早的只计数在 `dialogsDropped`。每个弹窗只告知一次。
- 用户正在回答时，agent 对该标签页的调用返回 `HUMAN_TAKEOVER`，不替用户作答。
- 账本动作是 `page.dialog`，每个弹窗一条，附来源站点；用户在 `prompt` 里输入的文字只记长度。同一标签页同一站点一分钟超过 60 个时放慢回答，其余合并成一条并记次数 `repeated`；用户可以勾选不再显示。
- 回答只经 DevTools 发出。`src/app/pageDialogs.ts` 接管 Electron 内部的 `-run-dialog` 事件，只暂存请求并绘制提示框；升级 Electron 时需要重跑 `npm run test:page-dialogs`。
- `beforeunload` 例外：Electron 要求当场回答。用户在地址栏输入的网址，同意后自动打开；页面里的链接，同意后要再点一次。Electron 不支持 `window.prompt()`，页面会直接收到异常。

### 后台标签页的绘制

桌面窗口里没有显示的标签页，画出的帧不会被合成上屏。连续几帧没有上屏后，Chromium 每秒只向这个页面要大约一帧，`backgroundThrottling: false` 管不到这一点：它只保证定时器照常走、`visibilityState` 一直是 `visible`。页面上只要有东西在动（加载动画、骨架屏、轮播），`requestAnimationFrame`、`IntersectionObserver`、`ResizeObserver` 和靠它们生成的列表就会慢几十倍。

- agent 用到一个标签页（打开、导航、读取、操作、等待）时，`src/browser/session/BackgroundPainting.ts` 对它开一路 16 像素、每秒约十张的截屏流（`Page.startScreencast`），图片直接丢弃。正在被截取的帧算作已绘制，页面恢复正常帧率；跨站导航和页内 iframe 都有效。
- 标签页不显示、不抢焦点、不改尺寸，用户看着的页面不变。最后一次使用 60 秒后停止，关闭标签页时立即停止。
- 用户自己放在后台、没有 agent 使用的标签页不受影响。外部浏览器和无界面服务模式也不走这条路。只要有一个标签页在这样绘制，窗口里其他隐藏的标签页也会跟着恢复帧率。

> **2026-12-27 · 0.40.2** — 后台绘制现也适用于 Chrome、Edge 等外部 Chromium 引擎。代码检查 Chromium 和 CDP 支持，排除本地界面和系统调用，不单独排除无界面模式。

### 睡眠与卡顿

生命周期每 3 秒跳一次。电脑睡过，和电脑因为换页或被别的程序占满而没有给 Waymark 时间，留下的间隔一样，所以间隔本身不说明原因。

- 迟到超过 5 秒时，用 `HostPlatform.sleptSince` 问系统是否睡过：Linux 比较睡眠时停走的时钟和不停走的时钟，macOS 读 `kern.waketime`，Windows 读系统日志里 Kernel-Power 最近一条睡眠或唤醒记录（42、107、506、507）。只有系统说睡过，且间隔超过 20 秒，才走恢复流程；系统没有回答时按没睡处理，不重启任何浏览器。
- 没睡过就是卡顿：账本记 `system/stalled`（损失的时间、当时的可用内存、是不是 Waymark 自己占用了 CPU），内存不足时立即停放空闲账号。
- `src/browser/hygiene/HostStrain.ts` 记住最近的卡顿。超时、连接丢失和“引擎忙”若发生在卡顿期间，改报 `HOST_STARVED`：说明是电脑慢，不是页面失败。`failedAs` 是原来的错误码，`mayHaveTakenEffect`、`outcome` 等字段照旧。调用方自己设的 `deadlineMs` 到点仍报 `TIMEOUT`。
- 恢复期间到达的调用最多等 15 秒（`LifecycleController.operational`），仍未恢复才返回 `BROWSER_RESUMING`。

### 浏览器没了

- 浏览器进程每半秒看一次（`onStopped`，`src/browser/engine/ownedProcess.ts`）。连接断开不作数：Windows 要等进程的最后一个线程结束才关掉它的连接，实测一次 10 秒，一次超过一分钟。进程一停就断开连接，正在进行的调用立刻以 `CONNECTION_LOST` 结束，`mayHaveTakenEffect` 说明有没有发出去过（`src/browser/session/browserGone.ts`）。
- 调用等多久和重新启动能用多久是两件事：一次调用最多等 14.8 秒（自己带 `deadlineMs` 的，等到它到点之前），之后返回 `BROWSER_DEGRADED` 和 `retryAfterMs`；启动继续进行，时限和第一次启动一样（`browser.hygiene.launchCdpTimeoutMs`，另加等旧文件夹释放和接回标签页的时间）。启动期间来的下一次调用接着等，不会立即被拒。
- 一次尝试失败后隔 30 秒再试，`retryAfterMs` 就是到那时的毫秒数。

### 更新时浏览器不关

管的是由 Waymark 启动的 Chrome、Edge、Chromium，服务器模式和桌面版都一样。代码在 `src/browser/engine/handover/`（和浏览器打交道）、`src/browser/session/Handover.ts`（标签页归谁）、`src/http/handover.ts`（任务、求助、MCP 会话）和 `src/app/strip.ts`（把标签页放回窗口）。

1. 旧进程启动守护进程（`keeper.ts`），它自己带看门狗：守护进程被杀，浏览器跟着结束。带指纹身份的浏览器先被它整个停住（`pagePause.ts`）。
2. 旧进程写交接记录，放开自己的看门狗，断开连接。从这一步起只有守护进程看着浏览器，到期没人来就正常关闭它。
3. 新进程读一次记录就删掉，核对进程号和启动时间、调试端口属于谁、浏览器版本、网络和身份设置，再凭一次性口令认领。任何一项不对都正常关闭浏览器，标签页回到“已收起”。
4. 新进程自己也停住页面、接上 Playwright，然后 `yield`（守护进程放开时区和语言，这两项同一时刻只认一个客户端）、装好身份、`release`、再装一次、`done`。

为什么要停住页面：DevTools 客户端一走，Chrome 立刻换回本机的时区、语言、平台和屏幕，另一个客户端事先设好同样的值也没用（145 和 158 实测）。只有“谁都没在运行”的时候换人才看不出来。`Debugger.pause` 停住已有的页面，新文档停在第一句 `debugger`，新的跨站框架也先跑到这一句。同一个会话设过的屏幕，再设一次 Chrome 不理会，所以新进程趁一切停住时先清掉再设。手机身份有自己的视口，它的变化要等页面重新运行才传到，页面会先看到本机的屏幕，所以这种配置走重启。来自别的站点、还在加载的框架拦不住，所以旧进程最多等它 5 秒，等不到就走重启。

桌面窗口里显示的只是这些标签页的画面，所以上面几步和窗口无关。旧窗口把标签页的编号从左到右写进实例记录，Waymark 自己的页面写路径，最前面的那个做上标记。新窗口最后才建画面，那时浏览器已经接管、服务器已经能应答，窗口出任何差错都丢不了标签页。窗口自带引擎的标签页随进程结束，回来时在原来的位置，用到时才加载。

记录有版本号。服务器写第 1 版。桌面版写第 2 版，因为 0.43 及更早的桌面版会接过浏览器却不给标签页留位置；那些版本读到第 2 版就正常关掉浏览器，从保存的工作区打开标签页。一个版本能读到自己为止的所有版本；读不懂更新的，也能凭 `pid`、`started`、`port`、`keeperPort`、`token` 把浏览器关干净，这五项在任何版本里意思都不变。

### 把配置租给外部程序

给 Playwright 之类的程序一条受控的 DevTools 连接，用法见 `docs/external-programs.md`。

- `src/core/inputLease.ts`：租约本身。谁（任务）拿着哪个对象（profile）的哪些输入、到什么时候、谁可以随时拿走。一个对象同时只有一个持有者，租约只结束一次并说明原因。
- `src/core/cdpGovernance.ts`：代理和规则之间的接口。代理只懂协议，规则只懂标签页、任务和人。
- `src/browser/engine/governedClient.ts`：一条受控连接。地址里有随机口令，只收一个客户端，拒绝网页（带 `Origin`）和绕过规则的单页地址；同一标签页的命令按到达顺序逐条检查；人拿着标签页时只放行框架结构类事件，被外部程序拦下的请求自动放行。
- `src/browser/session/leaseRules.ts` 按作用给命令分类，没列出的按脚本处理；`LeasedProfile.ts` 用和 agent 相同的检查（`assertAllowed`、`writeGuard`、`privilegedHook`、上传白名单）决定放行，并写账本；`CdpLeases.ts` 管租约的开始和结束。

每个租约有自己的端口和第二个 `StealthCdpProxy`，不带 Persona：Chrome 把屏幕等设置记在设它的那个会话上，后来的会话不能再设，也不能自己截图，所以截图交给主连接。Playwright 会把元素操作里的拒绝当成页面变化反复重试到超时，因此第二次重试后，拒绝原因改由下一条脚本带回。

## 5. 溯源模型

每个动作包含：事件 ID、单调序号、时间、会话、页面、动作、脱敏目标、快照 ID/SHA-256、前后 URL/标题、能力清单、耗时、状态和错误。快照与事件分开存储，避免重复正文。

审计用于回答：哪个 agent 在什么时间，基于什么页面证据，调用哪个能力，对哪个元素执行了什么动作，结果如何。审计不用于收集密码、Cookie、OTP 或完整浏览历史。





## 6. 扩展能力与检查

- 在 `src/capabilities/slots.ts` 查看能力插槽及接口要求。增加提供器时，参考[插件文档](plugins.md)和[示例](../examples/plugins/)。
- 工作流插件由 `src/ecosystem/PluginRuntime.ts` 执行。区分只读和写入任务，测试账号隔离、写入上限以及停止后的行为。
- 提交前运行 `npm run lint:arch` 检查模块依赖，运行 `npm run lint:size` 检查文件和函数大小。
