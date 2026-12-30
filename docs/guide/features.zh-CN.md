# Waymark 0.44.0 功能速查

按要做的事查找界面入口、命令、工具，以及哪些条件下不能用。

**[0.42.0 新功能](../releases/v0.42.0.zh-CN.md)**：在「自动化」添加本地脚本，按时间、文件到达或前一个任务结束触发。也可以连接站内助手。Windows 托管实例可选择在空闲时自动更新。

[English](features.md) · **简体中文** · [文档目录](../README.zh-CN.md)

- [接入](#启动与接入) · [阅读](#标签页与阅读) · [操作](#操作与接管) · [账号](#账号与网络)
- [采集](#定时采集与复用) · [回看](#回看与维护) · [设置](#设置) · [平台和内核](#平台和内核)

点功能名打开说明，展开折叠栏查看更多选项。**CLI** 栏里的命令都接在 `waymark` 后面，完整格式可查 `waymark --help`。**MCP** 后面是工具名。想对着界面操作，可以先看[图解控制台](tour.zh-CN.md)。

**起始版本**指这项功能出现的[版本](../../README.zh-CN.md#从-010-到-0402-走过了什么)，多项放在一起时，列出能确认支持整组功能的版本。标注 0.10.0 表示当时的公开版已经具备这项功能。之后在私有仓库开发的版本，这次随 0.40.2 一起公开。

**预览**表示实测覆盖还有限，包括本机 OCR、自动化功能包目录和 [MCP 中归入 extended、admin 两类的工具](../../src/mcp/toolProfiles.ts)。[工具列表](../tool-profiles.md)决定客户端能看到哪些工具，调用时仍要检查权限。**默认关闭**的功能需要你主动开启或配置。

## 启动与接入

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [桌面应用](../quickstart/README.zh-CN.md) | 安装应用，检查运行环境，打开或退出浏览器。 | CLI `setup` `start` `doctor` `stop` | 0.2.0 |
| [接手演示](../quickstart/README.zh-CN.md) | 在本机试填工单，练习暂停和接手，不用模型账号。 | CLI `demo` | 0.7.5 |
| [本机自检](../security.md) | 重放接手过程，检查访问限制和账号隔离，列出跳过的项目。 | CLI `verify` | 0.33.0 |
| [已连接的 AI](../tool-profiles.md) | 接入客户端，检查或修复已登记的连接地址。 | 已连接的 AI<br>CLI `clients` | 0.33.0 |
| [连接更多 AI 应用](../client-setup.zh-CN.md) | 按名字找到应用，一键连接或复制配置导入，再核对它是不是真的在用 Waymark。 | 已连接的 AI | 0.41.0 |
| [MCP 的两种接入方式](../tool-profiles.md) | 通过 HTTP 或标准输入输出接入，列出工具或传入 JSON 调用工具。 | `/mcp`<br>CLI `mcp` `tools` `call` | 0.2.0 |
| [Python 客户端](../../cli/README.md) | 用 `WaymarkClient` 在同一会话里连续调用。 | Python SDK | 0.10.0 |
| [JavaScript 客户端](../../npm/README.md) | 从源码目录使用 Node.js 或 TypeScript 版 SDK。 | SDK 源码 | 0.33.0 |
| [Chromium 服务](../quickstart/README.zh-CN.md#桌面应用与-chromium-服务) | 不开桌面窗口运行。在网页控制台查历史，用命令行暂停。 | 已构建的源码目录 · `npm run server` | 0.10.0 |

<details>
<summary><b>客户端配置、项目实例和工具选项</b></summary>

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [AI 使用说明](../../skills/waymark-browser/SKILL.md) | 把浏览器操作说明装到支持的客户端。 | CLI `install-skills` | 0.33.0 |
| [项目实例](../quickstart/README.zh-CN.md) | 用独立端口和数据目录启动无头实例。接入时使用它输出的地址。 | CLI `start` | 0.40.0 |
| [工具列表](../tool-profiles.md) | 选择 core、extended 或 full。能看见工具还得有权限才能用。 | MCP 连接 | 0.30.0 |
| [按连接调整](../tool-profiles.md) | 在一条连接上加快输入，或跳过操作后额外的页面采集。 | MCP 连接 | 0.31.0 |
| [按需找工具](../tool-profiles.md) | 在精简列表里查找和调用没列出来的工具。 | MCP `discover` | 0.32.0 |
| [分段读取](../tool-profiles.md) | 回复被截短时，用返回的偏移量或续读信息接着读正文和快照。 | MCP `read` `snapshot` | 0.33.0 |
| [翻页查看快照](../tool-profiles.md) | 首屏没有可见控件时，也可以继续翻页查找屏幕外的控件。 | MCP `snapshot` | 0.40.2 |
| [其他程序](../external-programs.md) | 让可信的 DevTools 客户端临时接入符合条件的外部浏览器账号。它能直接操作网站。 | CDP 租用接口 | 0.33.0 |

</details>

## 标签页与阅读

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [网页导航](../quickstart/README.zh-CN.md) | 新开页面，打开指定网址，后退、前进或刷新。 | CLI `open` `goto` `back` `forward` `reload`<br>MCP `navigate` | 0.10.0 |
| [选择标签页](../shared-control.md) | 列出、切换和关闭标签页。打开失败时，可用 `keepOnError` 留下新标签页。 | CLI `tabs` `activate` `close`<br>MCP `tabs` | 0.10.0 |
| [程序各用各的页面](../shared-control.md) | 同一个 AI 下的不同程序可以各自记住当前页面，也可直接指定标签页编号。 | CLI `whoami`<br>MCP `tabs` | 0.40.0 |
| [页面快照](../provenance.md) | 找到控件和元素引用，核对一次决策所依据的页面状态。 | CLI `snapshot`<br>MCP `snapshot` | 0.2.0 |
| [只看变化](../tool-profiles.md) | 对照上一次快照，只看发生了什么变化。正文没变时可以跳过重复读取。 | CLI `diff`<br>MCP `diff` `snapshot` | 0.13.0 |
| [读正文和搜索](../extract.md) | 读取文字或渲染后的 HTML，按段读取或找出匹配行。 | CLI `read` `grep`<br>MCP `read` `grep` | 0.10.0 |
| [按字段提取](../extract.md) | 从单项或列表中提取字段，把好用的选择器存成站点包。 | MCP `read` | 0.33.0 |
| [滚动长列表](../strategies.zh-CN.md) | 边滚动边读取信息流、表格或文档，读完回到起点。 | CLI `read --whole` | 0.37.0 |
| [等待](../quickstart/README.zh-CN.md) | 等文字或指定控件出现，也可以等一段时间。 | CLI `wait`<br>MCP `wait` | 0.2.0 |
| [截图和 PDF](../security.md) | 保存截图，在支持的环境里另存为 PDF。 | CLI `screenshot` `pdf`<br>MCP `screenshot` `pdf` | 0.10.0 |

<details>
<summary><b>恢复标签页、搜索和读取选项</b></summary>

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [限制跨任务操作](../shared-control.md) | 只允许 AI 操作自己的标签页，这项限制**默认关闭**。其他任务仍然不能随便关闭进行中任务的标签页。 | 设置 → 标签与内存 | 0.37.0 |
| [任务分组](../shared-control.md) | 按任务整理标签页，查看或更改分组。 | CLI `tab-groups`<br>MCP `tab_groups` | 0.10.0 |
| [窗口管理](../live-view.md) | 列出、新建或关闭桌面窗口。 | CLI `windows`<br>MCP `windows` | 0.10.0 |
| [恢复工作区](../memory.md) | 重启后，用到哪个标签页再加载哪个。 | 桌面窗口 | 0.14.0 |
| [整理标签页](../memory.md) | 查看临时页面，挂起闲置的标签页，需要时再打开。操作前先检查是否有未保存的输入。 | 运行记录 → 标签 | 0.36.0 |
| [故障恢复](../memory.md) | 浏览器崩溃后，可以从保留的标签页恢复工作。没提交的表单内容仍可能丢失。 | 运行记录 → 标签 | 0.40.0 |
| [实时接管](../live-view.md) | 在 Waymark 的窗口里查看和操作外部浏览器的标签页。 | 实时画面 | 0.11.1 |
| [按模式查找](../extract.md) | 用正则表达式筛选要读的网页文字。 | CLI `read` | 0.40.0 |
| [读取结果](../auth-status.md) | 区分正文、登录页、验证环节和错误。 | MCP `read` | 0.16.0 |
| [指定滚动区域](../input-port.md) | 界面绘制有延迟时，继续在指定区域内滚动。 | CLI `scroll`<br>MCP `act` | 0.40.2 |
| [Markdown](../extract.md) | 读页面时保留标题、链接等结构。 | MCP `read` | 0.39.0 |

</details>

## 操作与接管

<img src="../images/v040/zh/approval.png" width="820" alt="发布前先问：内容可以修改，可以只允许这一次，也可以拒绝">

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [鼠标](../input-port.md) | 点击、悬停，在两个控件之间拖动或指定移动距离。 | CLI `click` `hover` `drag`<br>MCP `act` | 0.8.0 |
| [键盘和表单](../input-port.md) | 填写、选择、打字、粘贴、按键或滚动页面。 | CLI `fill` `select` `type` `paste` `press` `scroll`<br>MCP `act` | 0.10.0 |
| [连续操作](../shared-control.md) | 一次调用连做几步。出错后先确认走到了哪一步，再决定是否重试。 | CLI `batch`<br>MCP `batch` | 0.12.0 |
| [核实结果](../provenance.md) | 区分输入已发出、观察到变化、结果已验证。 | MCP `act` | 0.32.0 |
| [暂停和恢复](../shared-control.md) | 暂停整个浏览器的自动化操作。恢复之前先检查页面。 | CLI `pause` `resume` `status` | 0.2.0 |
| [找人接手](../shared-control.md) | 发起求助、等待处理或撤销请求。 | CLI `help-request`<br>MCP `request_human_help` `await_human_help` | 0.9.0 |
| [提交前确认](../shared-control.md) | **默认关闭**。选 `review-writes` 后，在网页之外决定是否同意。 | CLI `confirm` | 0.33.0 |
| [共享账号](../shared-control.md) | 认领草稿或购物车，检查同时工作的任务。开启内核分片时不能按名称认领。 | CLI `claims`<br>MCP `tabs` | 0.33.0 |

<details>
<summary><b>精确输入、文件、脚本、安全与验证</b></summary>

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [精确点击](../input-port.md) | 打开右键菜单，或点控件内的指定位置。先核对菜单内容再继续。 | MCP `act` | 0.30.0 |
| [剪贴板](../plugins.md) | 通过所选插件在浏览器里复制和粘贴。默认使用虚拟剪贴板。 | MCP `act` | 0.10.0 |
| [输入节奏](../plugins.md) | 选择打字速度、操作节奏、鼠标和剪贴板插件。 | 设置 → 操作方式 | 0.16.1 |
| [对话框](../shared-control.md) | 预先指定弹窗出现时怎么处理，或查看操作返回的意外弹窗信息。 | MCP `act` | 0.33.0 |
| [操作时限](../tool-profiles.md) | 为导航、输入、等待或一组操作设定截止时间。超时重试前要确认输入是否已发出。 | MCP `navigate` `act` `wait` `batch` | 0.30.0 |
| [同名控件](../shared-control.md) | 缩小匹配范围，核对实际控件，包括框架里的控件。 | MCP `act` | 0.28.0 |
| [操作通道](../channels.zh-CN.md) | 查询能操作的对象和输入方式。内置通道用于浏览器标签页。 | MCP `discover` `act` | 0.37.0 |
| [上传](../security.md) | 从运行 Waymark 的电脑上选择允许上传的文件。 | CLI `upload`<br>MCP `upload` | 0.10.0 |
| [下载](../downloads.md) | 按网址或链接下载，列出已存文件，取回网页自己生成的文件。 | CLI `download` `downloads`<br>MCP `download` | 0.10.0 |
| [页面脚本](../page-scripts.md) | 在页面里执行 JavaScript。从 0.9.0 起默认开启，仍受权限和安全检查限制。 | CLI `eval`<br>MCP `evaluate` | 0.7.0 |
| [网站验证](../plugins.md) | 查看当前验证，也可以交给人。本机 OCR（**预览**） 能尝试识别简单图片。提示消失不能证明已经通过。 | CLI `challenge`<br>MCP `challenge` | 0.2.0 |
| [登录后交还](../host-login.md) | **默认关闭**。可信的聊天服务可以发起登录请求，在登录后接回控制权。 | 聊天服务接口 | 0.22.0 |
| [安全模式](../shared-control.md) | 默认使用 guard。可以改为审核风险操作，也可以只预演输入。 | 设置 → 需要我时 | 0.25.0 |
| [页面指引](../shared-control.md) | 用框、箭头或文字标出控件。不实际点击也能预览目标和安全判断。 | MCP `act` | 0.25.0 |
| [打断当前操作](../shared-control.md) | 连按两次 Esc 停下当前操作。继续之前先检查页面。 | 桌面窗口 | 0.25.0 |

</details>

## 账号与网络

<img src="../images/v040/zh/accounts.png" width="820" alt="按分组列出的账号，各自的状态、出口和标签页">

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [账号隔离](../profiles.zh-CN.md) | 给每个账号分别保存 Cookie 和站点数据。 | CLI `profiles`<br>MCP `profiles` | 0.8.0 |
| [选择内核](../profiles.zh-CN.md) | 按账号选内核。桌面新账号使用自动模式时优先尝试已安装的 Chrome。 | MCP `profiles` | 0.27.0 |
| [设备信息](../profiles.zh-CN.md) | 按账号指定屏幕、语言等，也可以沿用本机信息。 | MCP `profiles` | 0.12.0 |
| [账号管理](../profiles.zh-CN.md) | 分组、复制、导入导出、移入回收站或恢复。 | 账号 | 0.33.0 |
| [检查登录](../auth-status.md) | 让网站自己回答登录是否有效。部分站点的检查尚未经实测。 | CLI `auth`<br>MCP `auth_status` | 0.7.0 |
| [保存的登录](../protected-login.zh-CN.md) | 支持的网站默认可以保存和复用登录凭据。可以改成每次询问或全部停用。 | 保存的登录<br>CLI `passwords` | 0.34.0 |
| [恢复会话](../protected-login.zh-CN.md) | 密钥存储可用时，重启后能恢复会话 Cookie。网站仍可让会话失效。 | 保存的登录 | 0.38.0 |
| [跨电脑同步](../sync.md) | **默认关闭**。用文件夹、WebDAV 或 S3 同步加密后的账号数据，处理版本冲突。 | CLI `sync` | 0.33.0 |
| [账号代理](../proxy.zh-CN.md) | 跟随系统、直连、指定代理或按规则分流。 | MCP `profiles` | 0.8.0 |
| [代理池](../managed-pool.zh-CN.md) | 导入订阅、检查节点、按地区分配或轮换符合条件的节点。同地区故障切换**默认关闭**。 | MCP `network` | 0.31.0 |
| [网络规则与测速](../network-rules.zh-CN.md) | 预览匹配的规则，测试线路，检查节点延迟和设置流量限额。 | CLI `network`<br>MCP `network` | 0.40.0 |

<details>
<summary><b>设备细节、访客、导入和网络诊断</b></summary>

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [迁移浏览器内核](../profiles.zh-CN.md) | 从 Electron 迁移到 Chrome 或 Edge 前，用 `migrate` 的 `dryRun` 选项查看能迁移的 Cookie。 | MCP `profiles` | 0.31.0 |
| [更换设备](../profiles.zh-CN.md) | 可选显卡、屏幕、处理器信息，也可保留原设备。更换设备可能影响站点数据。 | MCP `profiles` | 0.32.0 |
| [账号诊断](../profiles.zh-CN.md) | 查最近的错误、线路状况和读取统计。设备诊断可以单独运行。 | CLI `profiles` `doctor fingerprint`<br>MCP `profiles` | 0.27.0 |
| [手机布局](../profiles.zh-CN.md) | **默认关闭**。仅在新建匿名账号时可选。在桌面测试触摸和手机尺寸的页面。 | 账号 | 0.33.0 |
| [访客账号](../profiles.zh-CN.md) | 创建有名字但不保留登录的账号，可用于公开页面采集。 | CLI `profiles --create reader --anonymous` | 0.40.0 |
| [模板和备注](../profiles.zh-CN.md) | 用模板复用账号参数，给下一次任务留备注、步骤和已知信息。 | MCP `profiles` | 0.33.0 |
| [扩展](../profiles.zh-CN.md) | 安装本地扩展包，分给支持的账号。AI 安装权限**默认关闭**。 | MCP `profiles` | 0.33.0 |
| [隔离运行](../profiles.zh-CN.md) | **默认关闭**。在外部浏览器中限制服务工作线程和启动选项。 | 账号设置 | 0.33.0 |
| [Cookie](../profiles.zh-CN.md) | 在有权限时查看、导入和导出。复制浏览器数据前要核对账号。 | CLI `cookies`<br>MCP `cookies` | 0.10.0 |
| [复用本机浏览器登录](../profiles.zh-CN.md) | 从其他浏览器自动复用 Cookie **默认关闭**。开启时可以限制来源浏览器和域名。 | 账号设置 | 0.15.0 |
| [从浏览器导入](../profiles.zh-CN.md) | 选择要从本机浏览器复制的 Cookie、网站存储、书签或历史，核对跳过的项目。 | CLI `cookies` | 0.37.0 |
| [节点域名解析](../adaptive-node-dns.md) | 查看代理节点域名解析失败的原因，在已配置的解析服务范围内重试。 | MCP `profiles` | 0.30.0 |
| [代理例外](../proxy.zh-CN.md) | 按目标网站指定哪些请求绕过账号代理。这些网站可能看到本机直连时的 IP 地址。 | MCP `profiles` | 0.37.0 |
| [公开节点](../proxy.zh-CN.md) | 公开列表只供访客使用。保留登录的账号不能选这些节点。 | 代理 | 0.39.0 |
| [临时代理](../proxy.zh-CN.md) | 为外部下载提供有时限的代理，也可以提前撤销。 | CLI `network` | 0.40.0 |
| [对照实验](../experiments.md) | 分别改变浏览器设置，比较网站看到的差异。 | CLI `experiment` | 0.33.0 |

</details>

## 定时采集与复用

<img src="../images/v040/zh/automations.png" width="820" alt="现成的采集策略">

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [盯热榜](../strategies.zh-CN.md) | 找出新上榜的条目，标出包含关注词的内容。 | `watch.hot-lists` | 0.39.0 |
| [盯账号和帖子](../strategies.zh-CN.md) | 跟踪公开账号、订阅源、频道或单条帖子。 | `watch.accounts` | 0.39.0 |
| [盯关键词](../strategies.zh-CN.md) | 收集指定来源里新出现的相关内容。 | `watch.words` | 0.39.0 |
| [盯价格](../strategies.zh-CN.md) | 跟踪商品链接的价格和有货情况。 | `watch.prices` | 0.39.0 |
| [盯网页改动](../strategies.zh-CN.md) | 比较整页或指定段落里发生变化的句子。 | `watch.pages` | 0.39.0 |
| [自动化表单](../recipes.md) | 查看、安装、填参数，现在运行或定时执行。发布授权**默认关闭**。 | 自动化<br>CLI `recipes` | 0.33.0 |
| [定时访问](../scheduled-workflows.zh-CN.md#建一条每日计划) | 创建、编辑、启用或暂停计划。重启后仍能查到运行记录和结果。 | CLI `schedules` | 0.23.0 |
| [指定账号](../scheduled-workflows.zh-CN.md#建一条每日计划) | 任务只用指定账号，找不到就停止。 | 定时任务 | 0.28.0 |
| [导出表格](../strategies.zh-CN.md) | 把采集内容或运行结果导出成 Excel 工作簿。 | CLI `recipes data --out overview.xlsx` | 0.40.1 |
| [按编号查结果](../recipes.md) | 用定时任务或自动化的运行编号查结果，核对漏读的页面。 | CLI `recipes runs --run ID` | 0.40.2 |
| [消息通知](../notifications.zh-CN.md) | 配置目的地前**默认关闭**。可以把采集结果和求助发到手机或群聊。 | 设置 → 需要我时 | 0.33.0 |

<details>
<summary><b>运行管理、脚本、技能和功能包</b></summary>

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [系统定时启动](../scheduled-workflows.zh-CN.md#让系统按时启动) | **默认关闭**。安装后，可以让任务计划程序、launchd 或 systemd 用户计时器到点启动任务。 | CLI `schedules` | 0.33.0 |
| [分组比较](../scheduled-workflows.zh-CN.md#跨赛道跟踪先定规则再看下一轮) | 同时采样，选定对照组，回看后续结果。 | CLI `schedules tracks` | 0.24.0 |
| [网站访问间隔](../scheduled-workflows.zh-CN.md#站点节奏) | 查看下一次可以访问的时间。网站拒绝后，后续访问可能推迟。 | CLI `schedules pace` | 0.33.0 |
| [定时任务工具](../scheduled-workflows.zh-CN.md#cli-和自动化) | 通过 MCP 管理计划、查询结果。 | MCP `schedules` | 0.31.0 |
| [单次运行](../recipes.md) | 运行计划、工作流或任务文件，保留执行记录。 | CLI `run` | 0.33.0 |
| [处理未完成的运行](../recipes.md) | 查看部分结果，续跑、中止，或者撤销定时任务授权。已经完成的步骤不会撤销。 | CLI `recipes` | 0.33.0 |
| [并行运行](../memory.md) | 在浏览器容量、网站访问间隔和可用资源允许时，同时执行互不干扰的任务。 | 定时任务 | 0.35.0 |
| [定时任务回收站](../scheduled-workflows.zh-CN.md#cli-和自动化) | 计划移入回收站后仍保留运行记录。可以恢复，也可以彻底删除。 | CLI `schedules` | 0.37.0 |
| [预览关注范围](../strategies.zh-CN.md) | 保存计划前，先看要跟踪的段落是否选对。 | 自动化 | 0.39.1 |
| [商品规格](../strategies.zh-CN.md) | 按商品链接里指定的规格跟踪价格。 | 自动化 | 0.39.1 |
| [脚本](../scripts.zh-CN.md) | 把反复做的步骤整理成可测试、可重放的操作流程。 | CLI `scripts`<br>MCP `scripts` | 0.13.0 |
| [保存技能](../tool-profiles.md) | 保存流程、按名称查找、记录使用情况。 | CLI `save-skill` `list-skills` `mark-skill-run`<br>MCP `save_skill` `list_skills` `mark_skill_run` | 0.10.0 |
| [精简列表里的技能](../tool-profiles.md) | 在 extended 里用同一个工具保存、列出、读取和标记技能。 | MCP `skills` | 0.30.0 |
| [插件与工作流](../plugins.md) | 查看、校验或运行工作流插件。授权前先审核代码。 | CLI `plugin`<br>MCP `plugins` | 0.15.0 |
| [已注册的能力](../plugins.md) | 查看本机各项能力由谁提供、版本是多少、是否声明会对外发送数据。 | MCP `capabilities` | 0.2.0 |
| [安装包目录](../plaza.md) | **预览**。安装、更新或回退自动化、功能插件和只含数据的站点包。 | 自动化 | 0.33.0 |
| [站点包](../plaza.md) | **预览**。用数据文件提供一个网站的控件名称、登录检查和读取说明。 | MCP `plugins` | 0.33.0 |

</details>

## 回看与维护

<img src="../images/v040/zh/task.png" width="820" alt="一次任务的步骤、标签页和数据">

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [任务历史](../provenance.md) | 查任务和步骤，按编号停止任务。stop 不带编号会退出应用。 | CLI `tasks` `task` `stop` | 0.9.0 |
| [管理中心](../provenance.md) | 找出某次会话，再看一个标签页里每一步做了什么。 | CLI `manager` `agents` `sessions` `session` | 0.6.0 |
| [操作记录](../local-data.zh-CN.md) | 对照快照检查一条事件。清理旧记录前先看保留期限。 | CLI `audit` `trace` `prune`<br>MCP `audit` | 0.6.0 |
| [网络记录](../network-record.md) | 默认开启记录。用命令行查请求或导出 HAR。在完整 MCP 列表中，`audit` 只能查操作记录。 | CLI `requests`<br>MCP `audit` | 0.33.0 |
| [数据面板](../provenance.md) | 找出慢步骤和重复操作，对比估算值和上报用量。 | CLI `stats` `insights` `usage` `dashboard`<br>MCP `stats` `report_usage` | 0.6.0 |
| [全局搜索](tour.zh-CN.md) | 在控制台里跨页面搜索设置和记录。 | 搜索一切 | 0.37.0 |
| [访问令牌](../access.md) | **默认关闭**。限制程序权限，非管理员令牌还可以限定可用账号。 | CLI `tokens` | 0.30.0 |
| [保护凭据](../secret-store.zh-CN.md) | 检查密钥保护方式、更换密钥。请保留原来的密钥环以便恢复。 | CLI `secrets` | 0.30.0 |
| [备份恢复](../backup.md) | 在本机备份，或选择便携模式，预演恢复。真正恢复时要先退出应用。 | CLI `backup` `restore` | 0.33.0 |
| [内存管理](../memory.md) | 挂起闲置账号、限制标签页数量。按闲置时间自动挂起标签页**默认关闭**。 | 设置 → 标签与内存 | 0.35.0 |

<details>
<summary><b>历史记录、控制台偏好、工作进程和升级</b></summary>

| 功能与文档 | 能做什么 | 在哪里用 | 起始版本 |
|---|---|---|---|
| [调用方身份](../provenance.md) | 确认谁在调用，给会话命名，方便日后查找。 | CLI `whoami` `name`<br>MCP `whoami` `name_session` | 0.6.0 |
| [浏览历史](../security.md) | 查当前和已关闭标签页的访问记录，默认只查自己的任务。 | CLI `history`<br>MCP `history` | 0.10.0 |
| [对比两次访问](../network-record.md) | 比较网站收到的内容。记录页面脚本读取了哪些浏览器信息的功能**默认关闭**，只对访客开放。 | CLI `requests` | 0.33.0 |
| [训练数据导出](../provenance.md) | 检查或导出会话中已隐藏敏感字段的样本。对外分享前仍需复核。 | CLI `traces`<br>MCP `traces` | 0.15.0 |
| [控制台布局](../localization.md) | 切换语言、外观和控件，查看或更改界面偏好。 | CLI `ui`<br>MCP `ui_config` | 0.18.0 |
| [批量管理](../several-at-once.zh-CN.md) | 多选账号、已存登录、任务、标签页或定时任务，逐项核对处理结果。 | 控制台各列表 | 0.37.0 |
| [显示时区](tour.zh-CN.md) | 选择 Waymark 和它发的消息用的时区；每个人还可以在自己的浏览器里另选一个。 | 设置 → 通用 | 0.40.0 |
| [本机服务](../access.md) | Electron 会保护 Waymark 自己的端口。对外部网页额外封锁其他本机回环端口的功能**默认关闭**。 | 网络设置 | 0.30.0 |
| [存储状况](../local-data.zh-CN.md) | 查看各项存储、占用空间和以往升级记录。 | MCP `instance` | 0.31.0 |
| [磁盘缓存](../local-data.zh-CN.md) | 设置浏览器配置的缓存上限。挂起时自动清缓存**默认关闭**。 | 浏览器设置 | 0.33.0 |
| [浏览器分片](architecture.zh-CN.md#多个进程怎样分工) | **默认关闭**。让不同的工作进程运行不同账号的浏览器。 | 内核设置 | 0.16.0 |
| [滚动升级](../rollout-routing.md) | 查看本机会话绑定和实例路由，不占用新线路。 | CLI `rollout` | 0.22.0 |
| [核验下载](../release-verification.md) | 替换应用之前核对下载的发布文件。 | CLI `setup` | 0.30.0 |
| [重启后自启](../service.zh-CN.md) | 安装服务前**默认关闭**。让电脑重启后重新运行 Waymark。 | CLI `service` | 0.35.0 |
| [实例登记](../service.zh-CN.md) | 移除已停止实例的登记信息，保留文件。 | CLI `forget` | 0.40.0 |

</details>

<details>
<summary><b>带子命令的命令组</b></summary>

| 接在 `waymark` 后面 | 可选的子命令 |
|---|---|
| `doctor` | `fingerprint` |
| `clients` | `repair` |
| `network` | `status`, `assign`, `nodes`, `rules` (get, set, test, explain), `settings`, `proxy`, `revoke`, `test` |
| `recipes` | `list`, `show`, `install`, `run`, `schedule`, `runs`, `data`, `resume`, `stop`, `allow`, `ungrant`, `save-script` |
| `schedules` | `list`, `pace`, `tracks`, `pool`, `track`, `results`, `replay`, `install`, `installed`, `uninstall`, `create`, `edit`, `run`, `stop`, `enable`, `disable`, `runs`, `review`, `remove`, `restore`, `purge` |
| `service` | `install`, `status`, `start`, `remove` |

全部参数见[命令行解析器](../../cli/src/waymark_browser/cli_parsers.py)、[命令模块](../../cli/src/waymark_browser/commands/)和[工具定义](../../src/mcp/tools/)。

</details>

## 设置

把使用真实账号的浏览器交给 AI 之前，先检查「需要我时」和「保存的登录」。本机程序默认有完整控制权。安排定时操作之前也要核对授权和网站规则。

<details>
<summary><b>控制台各项设置及对应的配置文件选项</b></summary>

| 分区 | 能调什么 | 参考 |
|---|---|---|
| 通用 | 语言、时区、主题、样式、间距、宽度、工具栏、界面模块和使用偏好 | [界面语言](../localization.md) |
| 需要我时 | 求助、操作审批、通知事件和接收渠道 | [共同操作](../shared-control.md) |
| 标签与内存 | 清理、闲置时间、并发量、重试、缩略图、焦点和标签页操作范围 | [内存](../memory.md) |
| 操作方式 | 防止输入冲突、鼠标活动、受保护的网站、键盘、剪贴板、动作节奏和 OCR 插件 | [插件](../plugins.md) |
| 保存的登录 | 是否保存、复用、询问和恢复会话 | [登录凭据](../protected-login.zh-CN.md) |
| 存储与同步 | 历史记录、结果文件和网站原文的保留时间，空间占用和账号同步 | [本机数据](../local-data.zh-CN.md) |
| 帮助 | 使用指南、诊断信息、设置文件和快捷键 | [控制台](tour.zh-CN.md) |

[控制台设置表](../../src/app/shell/console-settings-registry.js)列出了各个控件。[配置定义](../../src/core/settingsSchema.ts)还包含只能通过文件设置的选项。往桌面版的设置文件里加字段之前，先查看 `RUNTIME_SETTINGS`。

| 配置组 | 作用 |
|---|---|
| `environment`、`server`、`settingsFile`、`taskDirectory`、`access` | 实例环境、监听地址、文件路径和令牌策略 |
| `browser`、`engine`、`profiles`、`network`、`proxy` | 启动、输入规则、设备、内存、工作进程、线路和代理池 |
| `tasks`、`taskSettings`、`safety`、`auth`、`challenge` | 归属、清理、风险判断、登录检查和验证次数限制 |
| `downloads`、`uploads`、`extensions` | 文件位置、大小限制、可选扫描和扩展权限 |
| `capabilities`、`ecosystem`、`schedules`、`collecting`、`notifications` | 功能插件、可信代码、并发、数据保留和消息发送 |
| `audit`、`netlog`、`insights` | 截图、网络记录和用量估算 |
| `home`、`uiLanguage`、`uiTimezone` | 快捷链接、界面语言和显示时区 |

</details>

## 平台和内核

下表列出 [CI 配置](../../.github/workflows/ci.yml)安排的检查。「无专项」表示没有专门启动该内核跑端到端测试的任务。实际能否启动还取决于本机安装情况。

| 内核 | Linux | macOS | Windows |
|---|---|---|---|
| Chrome | 工具、账号、页面操作和故障恢复 | 同左 | 同左 |
| Electron 窗口 | 虚拟显示器、接手演示、访问限制、下载和 AI 操作记录 | 启停、下载、AI 操作记录和语言切换 | 启动和外部协议 |
| Edge | 无专项 | 无专项 | 无专项 |
| 独立 Chromium | 无专项 | 无专项 | 无专项 |
| Firefox | 无专项 | 无专项 | 无专项 |
| Camoufox | 无专项 | 无专项 | 无专项 |

桌面版新账号在自动模式下依次尝试 Chrome、Edge、Chromium，最后用 Electron。服务端默认用 Chromium。[Firefox 和 Camoufox](../../src/browser/engine/NonChromiumEngines.ts) 通过 Playwright 的 Firefox 启动器运行。找不到 Camoufox 时可能改用 Firefox。DevTools 临时接入等功能对内核有要求，详见[内核实现](../../src/browser/engine/providers/)和[账号限制](../profiles.zh-CN.md)。

[发布流程](../../.github/workflows/release.yml)记录 Linux 上的构建、静态检查和单元测试。某次提交实际跑了什么，要看[发布验证记录](../release-verification.md)。手机布局通过桌面浏览器模拟测试。[测试计划](../../scripts/release-checks.json)不覆盖实体手机、Windows 10、ARM 版 Windows 和 Linux，以及真实账号在实际网站上的操作。

下一页 → [图解控制台](tour.zh-CN.md) · [架构导读](architecture.zh-CN.md)
