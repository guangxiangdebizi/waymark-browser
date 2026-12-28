# Waymark 架构导读

顺着一次点击看 Waymark 如何决定能不能操作、事后留下什么记录，以及改动时该从哪些源码和测试入手。

[English](architecture.md) · **简体中文** · [文档目录](../README.zh-CN.md)

[全貌](#全貌) · [一次点击](#一次点击) · [四条常见路径](#四条常见路径) · [模块](#模块) · [插件](#插件) · [数据和升级](#数据和升级) · [信任边界](#信任边界) · [改哪里](#改哪里)

## 全貌

一份**账号配置**（profile）对应一套浏览器身份和网站数据。一次**任务**把调用方的相关操作归在一起。两个任务即使用不同标签页，只要共用账号，网站上的购物车也可能是同一个。**操作记录**能帮你查清谁做了什么，当时依据的是哪份页面信息。

```mermaid
flowchart TB
    P["人"] --> W["浏览器窗口和控制台"]
    A["AI"] --> M["MCP"]
    C["程序"] --> K["命令行或 SDK"]
    C --> H["HTTP"]
    K --> H
    K --> M
    W --> G["检查访问权限和任务归属"]
    M --> G
    H --> G
    G --> S["定时任务和自动化"]
    G --> B["读页面、执行操作、处理验证"]
    S --> B
    B --> E["内置 Electron 窗口<br/>Chrome、Edge、Chromium<br/>Firefox、Camoufox"]
    E --> N["账号的网络出口"]
    N --> R["代理池和网络规则"]
    R --> T["网站"]
    N --> T
    B -.-> D[("账号配置和操作记录")]
    B -.-> V[("登录凭据库和密钥")]
```

图里画的是运行时的调用路径。人也可以直接在标签页里操作。命令行和 SDK 通过本机控制接口调用浏览器。即使没连 AI，定时任务也可以运行。外部浏览器负责打开某个账号的网页时，桌面主窗口仍由 Electron 提供。

## 一次点击

假设 AI 在快照中找到一个按钮，准备点击。把标签页编号和这次快照给出的元素引用一起用。页面变了，同一位置可能已经换成另一个按钮。

```mermaid
sequenceDiagram
    participant A as AI
    participant M as MCP
    participant B as 浏览器运行时
    participant L as 操作记录
    A->>M: 调用 act，传入标签页、click 和元素引用
    M->>M: 检查权限和任务状态
    M->>B: 分派到浏览器通道
    B->>B: 找到标签页和控件，检查安全性
    B->>L: 记录开始，有快照依据时一并写入
    B->>B: 发出输入，观察页面
    B->>L: 记录成功或失败
    B-->>M: 返回结果或错误
    M->>L: 记录 mcp.call
    M-->>A: 返回工具结果
```

这里画的是已经走到发送输入的情况。被拒绝的调用可能更早结束。如果输入已经发出才超时，重试前先去网站核对。再点一次可能会多下一单。

<details>
<summary><b>按调用顺序读源码</b></summary>

1. [MCP 调用流程](../../src/mcp/pipeline.ts)记下调用方和调用编号，检查权限、时限，以及任务是否已停止或由人接管。
2. [act 工具](../../src/mcp/tools/actions.ts)交给[通道分派器](../../src/channels/Channels.ts)处理。当前只有一个[内置通道](../../src/channels/builtin.ts)，通过 [browserChannel](../../src/browser/browserChannel.ts) 调到 [BrowserRuntime](../../src/browser/BrowserRuntime.ts)。
3. [ActionRunner](../../src/browser/actions/ActionRunner.ts) 找到页面，核对元素引用，执行各项检查。[安全检查](../../src/browser/actions/ActionSafetyGate.ts)看的是实际要操作的控件。只要求预演时，会提前走另一条路径。
4. 发出输入之前，再确认能否写入。记录里可能同时有 `basisSnapshotId` 和 `basisSnapshotHash`。操作后，记录观察到的页面状态或失败原因。MCP 还会单独记录一次工具调用。[管理中心](../provenance.md)把这些信息串起来。

</details>

## 四条常见路径

### 提交前需要人点头

在 `review-writes` 模式下，识别出提交操作时，AI 会停下来等你决定。[共用网页时的操作规则](../shared-control.md)说明了哪些情况可能漏判。

```mermaid
flowchart TD
    A["核对目标和草稿"] --> Q["在网页之外询问本人"]
    Q --> D{"最先收到的答复"}
    D -->|拒绝或超时| X["停止"]
    D -->|同意| R["重新核对目标和共享任务"]
    R -->|有变化或已被阻止| X
    R -->|仍然允许| W["执行获准的操作，记下审批结果"]
```

[PendingConfirmStore](../../src/tasks/PendingConfirmStore.ts) 对同一个请求只接受一次答复。你可以在界面里或用 `waymark confirm` 处理。调用方不能加一个参数就自行批准。如果 AI 能任意执行本机命令，还要另外限制它的权限。自动化和验证流程的内部步骤不走这套 AI 操作审批，设定时任务之前要看清授权范围。

### 定时采集

1. 在「盯网页改动」里填好要跟踪的小标题。保存计划时，[自动化接口](../../src/schedules/recipePlans.ts)核对已安装的版本、输入内容和所需授权。
2. [调度器](../../src/schedules/scheduler.ts)按并发限制和[网站访问间隔](../../src/schedules/pace.ts)安排到期任务。内置公开采集策略自带访客配置。指定账号的计划必须找到该账号才能执行。
3. [自动化服务](../../src/ecosystem/recipes/service.ts)执行步骤，把完整结果存入[运行记录](../../src/ecosystem/recipes/journal.ts)。定时任务保留自动化的运行编号。用 `waymark recipes runs --run ID`，两边的编号都能查到结果。第二次读到的内容可以跟第一次比。读取失败时，不能就此断定原文消失了。

<details>
<summary><b>两份记录怎样对应到同一次运行</b></summary>

```mermaid
flowchart TD
    F["保存跟踪计划"] --> D["等待下次执行"]
    D --> C["检查并发量和站点间隔"]
    C --> R["用访客执行采集策略"]
    R --> J["自动化记录保存详细结果"]
    R --> H["定时任务历史保留运行编号"]
    H -.-> J
```

[调度器](../../src/schedules/scheduler.ts)分别计算访客采集、工作流模块和普通页面任务占用的名额。虚线表示通过运行编号查回结果。

</details>

### 请求怎样经过代理池

[账号路由](../../src/profiles.ts)先选择代理方案。走代理池时，[本机监听端口](../../src/browser/network/poolIngress.ts)把账号、用途和目标主机交给 [RoadRuntime](../../src/browser/network/roadRuntime.ts)。从上往下第一条生效且匹配的规则决定怎么连到所分配的节点。程序核对限额和线路状态，按规则尝试备用线路，也可能直接拦下请求。最后由节点访问网站。

「试一个网址」可以在不打开页面的情况下预览线路。`pool:none` 不用池里的节点，仍然走规则。普通的 `direct` 和 `system` 会离开代理池，池里的规则随之失效。另见[网络规则](../network-rules.zh-CN.md)和[代理分流](../proxy.zh-CN.md)。

<details>
<summary><b>规则怎样匹配，什么时候停止</b></summary>

```mermaid
flowchart TD
    A["代理池请求"] --> B{"有启用且匹配的规则吗"}
    B -->|有| C["采用第一条匹配规则"]
    B -->|没有| D["账号指定的线路或默认线路"]
    C --> E{"检查线路"}
    D --> E
    E -->|可用| F["分配的节点或本机出口"]
    E -->|可用备用线路| G["尝试下一条线路"]
    G --> E
    E -->|被拦截或已无路可走| X["停止"]
    F --> T["网站"]
```

[匹配逻辑](../../src/core/roadPolicy.ts)只取第一条符合条件的规则。备用线路来自这条规则的设置，不会接着往下匹配下一条规则。

</details>

### 一个账号从创建到升级

**新建**一份[账号配置](../profiles.zh-CN.md)，就有了独立的 Cookie 存储。**登录**后，保存的密码和网站会话各有自己的有效期。账号闲置时可以**挂起**，释放浏览器资源。要结束会话，仍需在网站上退出登录。

**同步**按需开启。[账号同步](../sync.md)在打开前拉取，关闭后加密上传。换电脑之前先处理版本冲突。**升级**前另做一份备份，保留原来的密钥存储。下一次启动时会先检查数据格式，再恢复工作。

<details>
<summary><b>已开启同步的账号怎样打开和关闭</b></summary>

```mermaid
flowchart TD
    A["新建账号"] --> O["打开并登录"]
    O --> P["结束工作并挂起账号"]
    P --> Y["已开同步时发送加密数据"]
    Y --> N["下次打开前拉取变更"]
    N --> C{"有冲突吗"}
    C -->|有| R["选择保留的版本"]
    R --> O
    C -->|没有| O
```

[同步服务](../../src/sync/service.ts)在浏览器打开和关闭时参与处理。重新打开时已有会话可能仍有效，是否需要再次登录由网站决定。

</details>

## 模块

上面讲的是运行时调用。源码的[依赖规则](../../.dependency-cruiser.cjs)另按层次划分。下表从底层往上排，每层可以引用本层和更低层，不能形成环。点文件名看实现，最后一列给出文档和测试。

<details>
<summary><b>按职责和依赖范围查源码</b></summary>

| 模块和主要文件 | 职责 | 可依赖的范围 | 文档与测试 |
|---|---|---|---|
| [core](../../src/core/) · [配置](../../src/config.ts)、[账号](../../src/profiles.ts)、[存储登记表](../../src/core/state/registry.ts) | 设置、接口定义、身份、密钥和存储格式 | 仅核心层 | [数据](../local-data.zh-CN.md) · [升级](../../tests/state_upgrade.test.ts) |
| [audit](../../src/audit/) · [AuditLog](../../src/audit/AuditLog.ts)、[Actor](../../src/audit/Actor.ts) | 确认调用方，保存事件 | 记录层及以下 | [记录](../provenance.md) · [事件](../../tests/audit.test.ts) |
| [capabilities](../../src/capabilities/) · [注册表](../../src/capabilities/CapabilityRegistry.ts)、[同步存储](../../src/sync/storage/) | 注册各项能力和存储后端 | 能力层及以下 | [插件](../plugins.md) · [能力](../../tests/capabilities.test.ts) |
| [browser](../../src/browser/) · [读页面](../../src/browser/perception/RuntimePerception.ts)、[操作](../../src/browser/actions/ActionRunner.ts)、[内核租用](../../src/browser/engine/EngineLeases.ts) | 读取页面、发送输入、管理内核 | 浏览器层及以下 | [输入](../input-port.md) · [结果](../../tests/action_outcome.test.ts) |
| [browser/network](../../src/browser/network/) · [代理池](../../src/browser/network/Pool.ts)、[线路](../../src/browser/network/roads.ts) | 选择并连接节点 | 浏览器层及以下 | [规则](../network-rules.zh-CN.md) · [路由](../../tests/network_roads.test.ts) |
| [browser/shard](../../src/browser/shard/) · [协调器](../../src/browser/shard/ShardCoordinator.ts), [分派器](../../src/browser/shard/ProfileShardRouter.ts) | 把每个账号分给一个工作进程，保持页面编号 | 浏览器层及以下 | [账号](../profiles.zh-CN.md) · [分片](../../tests/userdata_lock_and_shards.test.ts) |
| [tasks](../../src/tasks/) · [任务存储](../../src/tasks/TaskStore.ts)、[求助](../../src/tasks/HumanHelp.ts) | 会话分组、步骤记录、请人接手 | 业务层及以下 | [共同操作](../shared-control.md) · [任务](../../tests/backend_tasks.test.ts) |
| [channels](../../src/channels/) · [注册表](../../src/channels/ChannelRegistry.ts) | 匹配操作目标和能力 | 业务层及以下 | [通道](../channels.zh-CN.md) · [分派](../../tests/channels.test.ts) |
| [challenge](../../src/challenge/) · [协调](../../src/challenge/ChallengeBroker.ts)、[分类](../../src/challenge/classifier.ts) | 识别和处理验证 | 业务层及以下 | [插件](../plugins.md) · [复查](../../tests/challenge_recheck.test.ts) |
| [schedules](../../src/schedules/) · [调度器](../../src/schedules/scheduler.ts)、[存储](../../src/schedules/store.ts) | 安排执行时间，保存运行结果 | 业务层及以下 | [定时任务](../scheduled-workflows.zh-CN.md) · [调度](../../tests/schedules.test.ts) |
| [ecosystem](../../src/ecosystem/) · [插件](../../src/ecosystem/PluginRuntime.ts)、[自动化执行器](../../src/ecosystem/recipes/runner.ts) | 加载包，按授权执行工作流 | 业务层及以下 | [包](../plaza.md) · [自动化](../../tests/recipe_runner.test.ts) |
| [insights](../../src/insights/) · [依据](../../src/insights/Provenance.ts)、[统计](../../src/insights/Insights.ts) | 回看操作依据，汇总用量 | 业务层及以下 | [面板](../provenance.md) · [依据](../../tests/provenance.test.ts) |
| [sync](../../src/sync/) · [服务](../../src/sync/service.ts)、[占用](../../src/sync/claims.ts) | 协调不同版本和同时写入 | 业务层及以下，存储后端单列 | [同步](../sync.md) · [冲突](../../tests/sync_contention.test.ts) |
| [mcp](../../src/mcp/) · [服务](../../src/mcp/server.ts)、[调用处理](../../src/mcp/pipeline.ts) | 提供工具，限制调用 | 接口层及以下，不能直接引用 web | [工具列表](../tool-profiles.md) · [可见性](../../tests/mcp_tool_profiles.test.ts) |
| [http](../../src/http/) · [服务](../../src/server.ts)、[权限](../../src/http/accessControl.ts)、[网页](../../src/web/console.ts) | 提供控制台和控制接口 | 接口层及以下，含 web | [权限](../access.md) · [策略](../../tests/access_policy.test.ts) |
| [app](../../src/app/) · [桌面入口](../../src/app/desktopMain.ts)、[界面](../../src/app/shell/)、[服务入口](../../src/index.ts) | 启动应用、窗口和服务 | 各层，不能直接引用 web | [图解](tour.zh-CN.md) · [标签栏](../../tests/shell_strip.test.ts) |

各业务模块同层。`sync/storage` 归能力层。只有 HTTP、web 和 `server.ts` 可以引用 web。规则还为桌面通道预留了一层，跟浏览器层不能相互引用。当前版本没有这个目录，Electron 界面放在 app 里。

`npm run lint:arch` 还会检查[源码规则](../../scripts/check-arch-gates.mjs)和[存储规则](../../scripts/state-gates.mjs)。换文件要走原子写入，保存设置要先保护敏感信息，SQLite 只能由指定模块打开。通道和输入计划的接口文件只放类型。本机 Playwright 通过 CDP 连接时必须指定 `isLocal: true`。

</details>

### 多个进程怎样分工

`engine.shards` 默认为 `1`。改成 `auto` 或更大的数值后，由[协调器](../../src/browser/shard/ShardCoordinator.ts)统一管理 MCP、HTTP、任务归属和操作记录，浏览器交给工作进程。桌面版的默认账号仍留在主窗口，纯服务端可以把所有账号分给工作进程。

## 插件

一个插槽决定某一步**怎么做**，工作流描述**要做什么**，站点包提供网站数据。换一种鼠标移动方式不会自动获得提交表单的权限。

<details>
<summary><b>全部能力插槽</b></summary>

| 用途 | [注册表](../../src/capabilities/slots.ts)中的名称 |
|---|---|
| 移动和输入 | `pointer`、`scroll`、`keyboard`、`clipboard` |
| 安排输入方式和节奏 | `policy.input`、`pacing`、`idle`、`session.cadence` |
| 计划步骤，评估操作、风险和内容 | `policy.browser`、`policy.safety`、`discriminator.risk`、`discriminator.content` |
| 识别图片验证 | `ocr` |
| 发消息，打开同步存储 | `notifier`、`sync.storage` |

注册表核对插件实现了哪些方法。JavaScript 模块和子进程的写法见[插件接口](../plugins.md)，安装授权见[包管理](../plaza.md)。

</details>

## 数据和升级

**替换应用之前**，备份整个数据目录和自定义文件，保留原系统账号和密钥环。有些 JSON 文件只保存指向密钥的引用，单独复制没法恢复。

<details>
<summary><b>桌面版的默认路径，相对于应用目录</b></summary>

| 内容 | 位置 | 用途 |
|---|---|---|
| 账号 | `data/profiles.sqlite` 和 `data/electron-profile/` | 账号信息和浏览数据，也可另选目录 |
| 设置 | `data/electron-settings.json` | 桌面版设置。如果存在 `data/settings.json`，先读后者 |
| 操作记录 | `data/electron-audit/events.jsonl` 和旁边的 `snapshots/`、`screens/` | 操作历史、快照和可能保存的截图 |
| 登录凭据 | 账号目录里的 `waymark-login.bin` | 加密保存，与 Cookie 分开 |
| 敏感数据 | `data/secrets/` 和 `data/network/nodes.enc` | 受保护的设置和私有节点 |
| 任务 | `data/tasks/` 和 `data/collected/` | 定时计划、结果和采集内容 |
| 升级 | 浏览器数据目录里的 `waymark-state.json` 和 `data/state-backups/` | 上次使用的格式和升级副本 |

保留期限和恢复方法见[本机数据](../local-data.zh-CN.md)、[密钥存储](../secret-store.zh-CN.md)和[备份与恢复](../backup.md)。

</details>

[应用启动](../../src/core/state/start.ts)时打开各项存储。[升级程序](../../src/core/state/upgrade.ts)对照登记表检查格式，清点已有数据，在迁移前复制，迁移后检查是否丢失。必须做的备份失败就停止迁移。随后保护敏感信息，重试上次没清理完的目录。上述检查发生在安装程序替换文件**之后**，回退还要靠你另存的备份。

## 信任边界

- **网页**里的文字、链接和控件都不能直接信任。网站不能替你授权，网页访问控制端口也受限制。一个看似普通的按钮依然可能提交数据。
- **本机程序**在默认模式下有完整权限。保护好系统账号。[令牌模式](../access.md)按权限范围限制调用，有些令牌还可以限定账号。远端客户端拿到令牌就能使用相应权限。保持本机监听，另行保护自己搭建的连接通道。
- **插件**用你的系统权限执行。信任某个哈希之前先检查模块代码和导入项，变更后重审。了解插件或通知渠道会把哪些信息发出去。
- **操作记录**可能包含个人数据和自动截图。分享之前先看[本机保存策略](../local-data.zh-CN.md)。

## 改哪里

| 想改什么 | 从哪里读起 | 对应测试 |
|---|---|---|
| 哪些元素进入快照 | [快照视图](../../src/browser/perception/snapshotView.ts) | [快照测试](../../tests/snapshot_work.test.ts) |
| 点击何时要问人 | [安全检查](../../src/browser/actions/ActionSafetyGate.ts) | [统一检查](../../tests/safety_unified.test.ts) |
| 客户端能看到哪些工具 | [工具列表](../../src/mcp/toolProfiles.ts)和[权限](../../src/mcp/toolRights.ts) | [可见性](../../tests/mcp_tool_profiles.test.ts)和[访问控制](../../tests/access_policy.test.ts) |
| 增加采集策略 | [内置策略](../../src/core/plaza/recipes/)和[执行器](../../src/ecosystem/recipes/runner.ts) | [自动化服务](../../tests/recipe_service.test.ts) |
| 升级后怎样保留设置 | [设置定义](../../src/core/settingsSchema.ts)和[登记表](../../src/core/state/registry.ts) | [存储规则](../../tests/contract_state_gates.test.ts) |

下一页 → [功能速查](features.zh-CN.md) · [参与贡献](../../CONTRIBUTING.zh-CN.md)
