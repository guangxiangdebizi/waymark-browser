<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
<div align="center">

<img src="docs/images/logo.svg" width="76" alt="Waymark Browser">

# Waymark Browser

**Waymark 是一款桌面浏览器，你和 Claude Code、Codex 或脚本可以共用同一个窗口。**<br>
看着 AI 填表，哪一项填错了，就接过当前标签页，改完再交回去。<br>
想定时跟踪公开网页的变化，也可以直接在界面里设置。

[![PyPI](https://img.shields.io/pypi/v/waymark-browser.svg?color=5b5bd6)](https://pypi.org/project/waymark-browser/)
[![CI](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml/badge.svg)](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-2b7489)](LICENSE)

[English](README.md) · **简体中文** · [文档](docs/README.zh-CN.md) · [能做什么](#能做什么) · [0.46.0 有哪些变化](docs/releases/v0.46.0.zh-CN.md) · [从 0.10 到现在](#从-010-到-0402-走过了什么) · [从 0.10 升级](#从-0100-升级) · [实测结果](#实测结果) · [使用边界](#使用边界与注意事项)

</div>

在有桌面环境的电脑上，装好 **Python 3.9+** 和 **Node.js 22.13+（含 npm）**，打开终端依次运行这两行。

```bash
pip install waymark-browser && waymark setup && waymark start
waymark demo
```

Mac 上这两样都不用准备：[一行命令装好 Waymark](docs/quickstart/macos.zh-CN.md)，图标放进「应用程序」。

脚本会在本机填一张模拟工单，停在提交前。全程不用登录，也不用模型账号。点网页下方的「接管」，改一下「严重程度」，回到终端按回车。脚本再改标题时，你会看到 `HUMAN_TAKEOVER`。输入 `q` 退出演示，再点「交还」。

[快速上手](docs/quickstart/README.zh-CN.md) · [Waymark Range 靶场](https://github.com/guangxiangdebizi/waymark-range) 可以对比同一个测试网站在 Waymark 和普通 Chrome 里分别看到了什么。

<details>
<summary><b>首次安装、pipx 和 Windows PowerShell</b></summary>

Python 安装包已附带应用源码。`waymark setup` 会下载依赖和 Electron，在本机构建应用。以后再打开，只需运行 `waymark start`。启动失败时用 `waymark doctor` 排查。

- 如果系统限制直接用 pip 安装，可以在虚拟环境里操作，或把第一条 pip 命令换成 `pipx install waymark-browser`。
- 如果终端不支持 `&&`，把各条命令分开运行。Windows 拦截启动器时，用安装这个包的 Python 来运行，例如 `python -m waymark_browser setup` 和 `python -m waymark_browser start`。
- 服务器没有图形界面时，见[桌面应用与无头运行方式](docs/quickstart/README.zh-CN.md#桌面应用与-chromium-服务)。

</details>

---

## 为什么开源

跟 AI 共用一个浏览器时，我想知道它刚才做了什么，也想知道自己什么时候能接手。我把 Waymark 开源，希望能为全球的网络安全、AI 安全和数据安全出一份力。无论是各个国家、企业、其他组织，还是个人，哪怕只用上其中一项功能，能把自己的安全基础设施往前推进一点，我就觉得值得。我坚信开源是互利、合作、共赢的事：你可以接着我的工作往下做，我也能从你的改进里学到东西。不管你在哪里、做哪一行，如果你也有同感，欢迎和我同频共振，一起进步。

| 谁在用 | 用 Waymark 浏览器可以做什么 |
| --- | --- |
| 让 AI 在浏览器里工作的企业 | 开启令牌模式，给智能体的[令牌](docs/access.md)只授予一个工作配置（profile）的读取权限。 |
| 网站运营或安全防守人员 | [找出被拒绝的请求](docs/network-record.md)，查看自己的网站当时返回了什么。 |
| 隐私或数据保护团队 | [对比两次访问](docs/network-record.md)，查出哪些字段只在其中一次发给了某个接收方。 |
| 研究人员或教师 | 在[模拟工单演示](docs/quickstart/README.zh-CN.md)中接管标签页，让学生看看它再次尝试填写时会发生什么。 |
| 公共机构 | 在[管理中心](docs/provenance.md)逐步回看一次操作，查到智能体当时依据的页面快照。 |
| 在自己电脑上使用的个人 | 把[已保存的登录信息](docs/protected-login.zh-CN.md)设为每次使用前先征得自己同意。 |

不涉及敏感信息的使用反馈，可以[提 Issue](https://github.com/guangxiangdebizi/waymark-browser/issues) 或到[讨论区](https://github.com/guangxiangdebizi/waymark-browser/discussions)交流。[贡献指南](CONTRIBUTING.zh-CN.md)里有本地演示和提交改动的方法。

## 能做什么

**不接模型也能运行脚本。** 在「自动化」里直接[添加脚本](docs/mounting.zh-CN.md)，也可以打开[助手](docs/assistant.zh-CN.md)接入模型。输入「每个工作日早上八点半」，先核对下次运行时间，再保存。[定时任务](docs/scheduled-workflows.zh-CN.md)也能只跑一次、接着上一个任务跑，或等文件到齐再跑。

**自己决定保留多少提示。** 「设置 → 通用 → 页面引导」和界面样式互相独立。自动模式在你多次使用同一页面后收起介绍，点信息图标仍能看到。也可以选「始终展开」或「始终收起」。手机和电脑连到同一个 Waymark 时共用这份本机记录。

**让 Claude Code 或 Codex 操作网页，自己随时接手。** 打开控制台 `http://127.0.0.1:9510/home`，在「已连接的 AI」里接入客户端，让它先填好草稿。AI 求助时，在主页点「我来处理」接手那个标签页，改完点「完成」交还。侧栏里的「暂停全部 AI」或命令 `waymark pause` 会暂停整个浏览器的自动化操作。

<p align="center"><img src="docs/images/handoff-4steps-zh.png" width="920" alt="Claude Code 填写模拟工单。用户接管标签页，改了严重程度，再去管理中心核对填写步骤。"></p>

**连接更多 AI。** 在[已连接的 AI](docs/client-setup.zh-CN.md)里搜索千问办公、Cherry Studio、Gemini CLI、Kimi Code CLI、LM Studio 等应用，分别查看配置状态和实际活动。

<details>
<summary><b>通过模型上下文协议（MCP）手动接入</b></summary>

按你用的客户端选一条命令。如果启动时显示的端口不同，把下面的端口换成实际值。

```bash
# Claude Code
claude mcp add --transport http --scope user waymark "http://127.0.0.1:9510/mcp?profile=extended"
# Codex
codex mcp add waymark --url "http://127.0.0.1:9510/mcp?profile=extended"
```

客户端走标准输入输出时，命令填 `waymark`，参数填 `["mcp", "--autostart", "--profile", "extended"]`。还可以运行 `waymark install-skills`，给支持的客户端装一份[使用说明](skills/waymark-browser/SKILL.md)。

[让自己的 AI 试填这张工单](docs/quickstart/README.zh-CN.md#让你自己的-agent-来填)。交还后，让它重新获取页面快照。中断的调用不会自动重跑，刚才的操作可能已有一部分发到了网站。

</details>

**同一网站，几个账号同时在线。** 在「账号 → 新建账号」给每个账号建一份[浏览器配置](docs/profiles.zh-CN.md)。每份配置单独保存 Cookie 和网站数据，可以分别选代理，设置网站看到的屏幕尺寸、语言等设备信息。登录前先看「设置 → 保存的登录」。默认情况下，Waymark 可以保存密码，AI 再用时不会先问你。

<details>
<summary><b>选代理、查线路，或换台电脑接着用</b></summary>

可以用固定代理，也可以往[代理池](docs/proxy.zh-CN.md#代理池)里添加订阅，指定节点或地区。选择自动分配或按地区分配时可以轮换节点，也可以启用同地区故障切换。公开列表里的节点只供不保留登录的访客使用。

在「账号 → 网络规则」里点「试一个网址」，无需访问网站就能看它会走哪条线路。[网络规则](docs/network-rules.zh-CN.md)只影响 Waymark。想换台电脑用同一个账号，可以用自己的存储空间开启[加密同步](docs/sync.md)。

<img src="docs/images/v040/zh/network.png" width="820" alt="代理池里的节点、延迟和使用各节点的账号，使用演示数据">

</details>

**定时采集公开数据。** 「自动化」里有五种[现成的采集策略](docs/strategies.zh-CN.md)，可以盯热榜、账号和帖子、关键词、价格或网页改动。比如只关心公告里的一段话，在「盯网页改动」里贴上链接，填好小标题，设成每天看一次。第一次记下原文，以后就能看到哪句话改成了什么。采集用独立的访客，不用你已登录的账号。

<details>
<summary><b>查结果、导出表格、收提醒</b></summary>

定时检查需要 Waymark 保持运行。打开「定时任务」就能看每次读到了什么、哪些页面没读到。也可运行 `waymark recipes runs --run ID`，把 `ID` 换成定时任务或自动化的运行编号。可以把结果[发到聊天工具里](docs/notifications.zh-CN.md)。通知渠道已配置，消息是否送达还需另行确认。

```bash
waymark recipes show watch.prices
waymark schedules list
waymark recipes data --out overview.xlsx
```

</details>

**让多个 AI 同时工作。** 把几个客户端连到同一个 Waymark，给每个任务单独开标签页。用 `waymark tabs --mine` 只看自己开的页面。同一账号下的任务仍然共用登录状态和购物车。哪些操作需要等另一个任务做完或重新核对，见[共用网页时的操作规则](docs/shared-control.md)。

**核对每一步的依据。** 运行 `waymark manager` 打开「管理中心」，按 AI、会话、标签页找到具体步骤。查看点击或填写记录，就能核对当时的操作对象、页面快照和快照的 SHA-256 哈希值。[数据面板](docs/provenance.md)会列出失败和重复操作，浏览器相关的 token 数是估算值。在控制台点选图例中的 AI 就能筛选报告，点击最近的失败记录可查看当时的操作。

**从程序里调用。** 安装包里有 [Python SDK 和命令行工具](cli/README.md)。程序也可以通过 MCP 操作网页，或直接调用本机的 HTTP 接口。

<details>
<summary><b>Python 和 HTTP 示例、常用命令与 MCP 工具表</b></summary>

启动 Waymark 后，可以用 Python 读一个网页。

```python
from waymark_browser import WaymarkClient

with WaymarkClient(agent="report") as browser:
    print(browser.read(url="https://example.com"))
```

桌面版默认地址是 `http://127.0.0.1:9510`。用 `GET /health` 查看服务是否就绪，用 `GET /api/profiles?profile=default` 查看默认账号的配置。开启[令牌模式](docs/access.md)后，查询账号配置需要带访问令牌。

```bash
waymark open https://example.com
waymark snapshot
waymark read --limit 2000
waymark audit
```

## MCP 工具

地址以 `/mcp` 结尾时默认列出全部工具。选用[精简工具列表](docs/tool-profiles.md)时，用 `discover` 查找其余工具。要限制权限，请启用访问令牌。

| 工具 | 用途 |
|---|---|
| `tabs`, `tab_groups`, `windows`, `navigate` | 打开和整理网页 |
| `snapshot`, `read`, `grep`, `diff` | 找控件、[提取字段](docs/extract.md)、看页面变化 |
| `act`, `batch`, `wait`, `evaluate` | 操作页面、等待结果、运行页面脚本 |
| `screenshot`, `pdf`, `upload`, `download` | 截图、存成 PDF、传文件 |
| `challenge`, `request_human_help`, `await_human_help` | 查看验证进度、请人接手 |
| `profiles`, `network`, `auth_status`, `cookies` | 管理账号、线路和登录状态 |
| `scripts`, `schedules` | [重放操作](docs/scripts.zh-CN.md)、安排定时任务 |
| `automations` | [添加、运行、定时各种语言的脚本](docs/mounting.zh-CN.md) |
| `save_skill`, `list_skills`, `mark_skill_run` | 在完整列表里保存和复用操作流程 |
| `whoami`, `name_session`, `history`, `audit`, `traces` | 确认调用者、回看操作过程 |
| `stats`, `report_usage` | 对比估算值和上报的用量 |
| `instance`, `ui_config`, `capabilities`, `plugins` | 检查应用状态、调整界面、更换[插件](docs/plugins.md) |
| `discover`, `skills` | 在精简列表中查找工具，或在 extended 列表里管理操作流程 |

</details>

---

## Waymark 是怎么工作的

人和 AI 可以共用一个标签页。Waymark 先检查调用权限和任务归属，再把操作交给对应账号的浏览器，并记下这一步的依据。

```mermaid
flowchart TD
    A["AI 或程序"] --> B["权限和任务检查"]
    B --> C["账号中的浏览器标签页"]
    P["人"] --> C
    C --> D["网站"]
    C -.-> E["操作记录"]
```

[文档目录](docs/README.zh-CN.md) · [架构与模块](docs/guide/architecture.zh-CN.md) · [功能速查](docs/guide/features.zh-CN.md) · [图解控制台](docs/guide/tour.zh-CN.md)

## 从 0.10 到 0.40.2 走过了什么

**0.10.0** 之后到 **0.40.2** 的版本在私有仓库里开发，随 **0.40.2** 一起公开。下方时间线也列出了此后的公开版本。

| 版本 | 原来哪里不顺手 | 改了什么，现在怎么用 |
|---|---|---|
| 0.11–0.18 | AI 反复读整页，几个任务还会抢键盘。 | 用 `waymark snapshot --since last` 只看变化。每个 AI 用自己的标签页输入，你可以接着用别的标签页。 |
| 0.19–0.28.1 | 定时任务可能用错账号，页面上有同名按钮时容易点错。 | 给任务指定账号，找不到就停。目标不唯一时，缩小查找范围再试。 |
| 0.29–0.35.1 | 升级可能影响登录，一个慢任务还会拖住其他定时任务。 | 升级时会核对保存的数据。把互不相关的任务分给不同账号，就可以一起跑。 |
| 0.36–0.38 | 后台页面加载不动，长列表只能读到眼前几行，重启后又得登录。 | 后台标签页也能继续加载。用 `waymark read --whole` 边滚动边读列表。有可用的密钥存储时，重启还能恢复会话 Cookie。 |
| 0.39–0.40.2 | 盯个价格也要自己编流程，事后还难查走了哪条线路、结果放在哪。 | 在「自动化」设降价提醒，在「网络规则」预览线路，拿定时任务的运行编号就能查到结果。 |

<details>
<summary><b>展开看每个版本和日期</b></summary>

日期取自各版本的提交记录。更多细节见[更新日志](CHANGELOG.md)。

| 版本 | 日期 | 主要变化 |
|---|---|---|
| 0.10.0 | 2026-12-16 | 上一个公开版本，支持多个 AI 并行工作和受保护的登录 |
| 0.11.0 | 2026-12-09 | 不同账号可选用不同的浏览器内核 |
| 0.11.1 | 2026-12-09 | 在 Waymark 窗口里也能操作外部浏览器的标签页 |
| 0.11.2 | 2026-12-09 | 自动识别系统语言和虚拟环境里的 Python |
| 0.11.3 | 2026-12-09 | 修正任务步骤和截图的对应关系 |
| 0.12.0 | 2026-12-09 | 各账号有自己的设备信息，一次调用可以连做几步 |
| 0.13.0 | 2026-12-09 | 只读变化，重放保存的操作 |
| 0.14.0 | 2026-12-09 | 重启后保留标签页，用到时再加载 |
| 0.15.0 | 2026-12-10 | 区分一次性口令和图片验证 |
| 0.16.0 | 2026-12-10 | 读网页时区分正文、登录页和网络错误 |
| 0.16.1 | 2026-12-10 | 可以选打字速度，修好富文本编辑器漏掉开头几个字的问题 |
| 0.17.0 | 2026-12-10 | 同一账号在不同内核里保持一致的设备设置 |
| 0.18.0 | 2026-12-12 | 桌面上的不同标签页可以同时接收输入 |
| 0.19.0 | 2026-12-13 | 根据网页结构识别验证环节 |
| 0.19.1 | 2026-12-13 | 修复 Python 客户端的一种本机连接故障 |
| 0.19.2 | 2026-12-13 | 检查网络出口时不带 Cookie |
| 0.20.0 | 2026-12-13 | 修复文件选择和光标定位问题 |
| 0.21.0 | 2026-12-14 | 能查代理为什么连不上、账号哪份设置生效了 |
| 0.22.0 | 2026-12-15 | 用到时再启动浏览器，闲置的账号可以先挂起 |
| 0.23.0 | 2026-12-16 | 重启后保留定时访问计划 |
| 0.24.0 | 2026-12-16 | 按同一时间表采集，分组比较结果 |
| 0.25.0 | 2026-12-16 | 执行有风险的操作前，核对实际要操作的对象 |
| 0.26.0 | 2026-12-18 | 客户端断开时保护未提交的草稿 |
| 0.27.0 | 2026-12-18 | 桌面版新建账号优先用已安装的 Chrome |
| 0.28.0 | 2026-12-19 | 定时任务可指定账号，按文字查找控件更准确 |
| 0.28.1 | 2026-12-19 | 恢复使用系统检查规则生效前创建的账号 |
| 0.29.0 | 2026-12-19 | Windows 实例可以原地升级 |
| 0.30.0 | 2026-12-22 | 可以给访问令牌限定权限，加密保存敏感信息 |
| 0.31.0 | 2026-12-22 | 运行中能换代理，升级时核对数据 |
| 0.32.0 | 2026-12-23 | 区分操作已发出、页面有变化和结果已验证 |
| 0.33.0 | 2026-12-23 | 填表就能运行自动化，同一账号可跨电脑同步 |
| 0.34.0 | 2026-12-24 | 默认保存并复用在网站上成功登录的凭据 |
| 0.35.0 | 2026-12-24 | 相互独立的定时任务可以并行运行 |
| 0.35.1 | 2026-12-24 | 外部浏览器卡死后自动重启 |
| 0.36.0 | 2026-12-25 | 控制台把账号、代理和已存登录分开显示 |
| 0.37.0 | 2026-12-25 | 能读滚动加载的长列表，保护其他任务正在用的标签页 |
| 0.38.0 | 2026-12-25 | 有可用密钥时，各浏览器内核都能恢复会话 Cookie |
| 0.39.0 | 2026-12-26 | 加入五种现成的公开网页采集策略 |
| 0.39.1 | 2026-12-26 | 按链接里的商品规格盯价，预览要跟踪的段落 |
| 0.40.0 | 2026-12-27 | 加入网络规则，每个程序分别记住自己正在用的标签页 |
| 0.40.1 | 2026-12-27 | 修复 Excel 导出和单条帖子的链接 |
| 0.40.2 | 2026-12-28 | 按运行编号查结果，滚动不再串到别的区域，大段回复可分页读取 |
| 0.40.3 | 2026-12-28 | 离开带 Service Worker 的网站后能再次打开，另有一位贡献者的十一处修复 |
| 0.41.0 | 2026-12-29 | 控制台能多连接十一个 AI 应用，数据面板更好读，还有同一位贡献者的十三处修复 |
| 0.41.1 | 2026-12-29 | Windows：只是 Waymark 里的画面出错时，网页不再被关掉；打不开的地址可以重试；不再改动文件资源管理器的快捷方式 |
| 0.42.0 | 2026-12-29 | 一步挂载脚本，按文件或前序任务触发，比较运行结果；内置 AI 助手、自适应布局和 Windows 托管实例自动更新 |
| 0.42.1 | 2026-12-30 | 安全修复：陌生网页连不上浏览器的调试端口。长表单能填完，窗口最小化时新标签照常可用；脚本、定时、助手、更新和控制台也修了一批问题 |
| 0.42.2 | 2026-12-30 | 手机模式下，等审计截图完成再点上传，拖动结束后再松手，减少下一次点按失效。 |
| 0.43.0 | 2026-12-30 | 自动更新会自己装需要的依赖包。登录页不再被当成验证，内存不够时不关正在看的窗口，Mac 上一行命令就能装好 |
| 0.44.0 | 2026-12-31 | 桌面窗口里的网站要用摄像头、麦克风、位置，得先问你；标签小图标不再让网站看到你的真实地址。你同意发布什么，就只发布什么。更新时浏览器不关，每个自动化有自己的页面 |
| 0.45.0 | 2026-12-31 | 新账号的浏览器从启动起就是账号自己的时区、语言和鼠标，每个进程都一样。每条联网的路都登记在册、有检查。会打开新窗口的点击不再多等三秒 |
| 0.46.0 | 2027-01-01 | 在设置里保留兼容补丁或切换到本机内核，支持按账号选择和恢复。启动前重新校验内核。Windows 研究版仅提供源码和构建说明。 |

</details>

## 从 0.10.0 升级

Windows 托管实例首次升到支持严格空闲检查的版本后，用 `waymark update enable` 开启自动更新，`waymark update status` 查看各实例结果，`waymark update disable` 关闭。0.41.1 及更早版本仍需先手动升级一次。自定义数据目录需单独登记，详见[使用条件与恢复步骤（英文）](docs/rollout-routing.md#automatic-updates-between-jobs-windows)。

可以直接升级。**先保存草稿，退出 Waymark。** 应用默认装在 `~/.waymark/app`。把整个 `data/` 目录、自定义配置和插件备份到应用目录之外。旧版读不了新版的登录凭据格式，回退时要用到这份备份。

Node.js 的最低版本提高到了 **22.13**。请在原来的 Python 环境里运行下面两条命令。只更新 Python 包，桌面应用还会停在旧版。

```bash
pip install -U waymark-browser
waymark setup
```

用 pipx 安装的，第一行改用 `pipx upgrade waymark-browser`。自选安装目录的，第二行改用 `waymark setup --dir DIR`，把 `DIR` 换成原目录。安装程序会保留 `data/` 和 `config/local.json`，替换随应用发布的文件。如果还改过其他文件，启动前补回去。

```bash
waymark start
waymark doctor
```

自选安装目录的，启动命令改用 `waymark start --app-dir DIR`。

- **接入 AI 前，先检查[保存的登录](docs/protected-login.zh-CN.md)。** 现在直接在支持的网站上登录，Waymark 也能保存凭据。默认情况下，AI 在同一份账号配置里再次登录该网站时不会先问你。在自己的终端里运行 `waymark passwords --approval ask`，可以改成每次先问。运行 `waymark passwords --enabled off` 可停用保存和复用。已存的密码和当前会话都会保留。要结束会话，请在网站上退出登录。
- **用 `waymark profiles` 核对账号。** 有浏览数据的 Electron 账号仍用原内核。桌面版新账号依次尝试 Chrome、Edge 和 Chromium，都不可用才用 Electron。运行 `waymark secrets` 检查[密钥存储](docs/secret-store.zh-CN.md)。保留原来的系统用户和密钥环。没有可用的密钥存储时，Waymark 无法保存新凭据。

<details>
<summary><b>旧脚本、MCP 客户端、插件和 HTTP 接口需要改什么</b></summary>

- **MCP 客户端。** 如果依赖旧工具名或快照的 `refs` 映射表，保留原来的 `/mcp` 地址，或指定 `?profile=full`。从控制台新接入的客户端默认用 `extended`。[回复被截短时](docs/tool-profiles.md)，根据 `nextOffset` 或 `leftOut.rest` 继续读取。
- **脚本。** 工具收到未知的顶层参数会返回 `USAGE`。`snapshot.mode` 和 `snapshot.depth` 会被忽略并附带提示，可以删掉。请用浏览器返回的标签页编号和新快照里的元素引用。打开网页失败时，新标签页可能自动关闭。传入 `keepOnError: true` 可以留下来排查。AI 不能再关闭其他任务正在用的标签页。
- **[工作流插件](docs/plugins.md#workflow-plugins)。** 把本地 `.mjs` 模块写进 JSON 清单，检查过代码再把哈希值加入 `ecosystem.trustedModules`。改动后要重新审核。点击操作要放在写入流程里。
- **[实时画面](docs/live-view.md)。** `POST /api/copilot/:pageId/act` 不再接受旧版单独的点击、拖动、打字、按键或滚轮命令。请发送完整的 [`human.raw` 手势](src/core/manualInput.ts)，样本数要和实际条数一致。
- **其他 HTTP 调用。** `POST /api/notifications/test` 没指定 `channel` 时，会向所有已配置的渠道发测试消息。把 `/assets/translations.cjs` 换成 `/assets/i18n/<locale>.js`，从 `globalThis.WaymarkCatalog` 读取界面文字。

### 配置

桌面版的设置在 `data/electron-settings.json`。任务闲置时默认保留标签页。想沿用原来的清理方式，把 `taskSettings.tidyOnIdle` 设为 `true`。本地测试站点需要和普通网页一样的输入节奏时，在 `browser.inputRules` 里指定站点来源，档位选 `standard_web`。另见[设置项](src/core/settingsSchema.ts)和[安装包校验](docs/release-verification.md)。

</details>

---

## 实测结果

| 测试 | 测到了什么 | 适用范围 |
|---|---|---|
| [AgentShield](docs/benchmark-agentshield.md) | 在动态表单上，Waymark 0.5.0 得分 0.13，browser-use 得分 0.96，论文中的真人得分 0.04。0 代表真人，1 代表自动化。 | 这里只列出旧版在动态表单上的结果。两个客户端用同一个模型，各测 10 次，真人 6 次。反应时间中位数为 Waymark 6.6 秒、真人 3.3 秒。 |
| [AI 从页面里能读到什么](benchmarks/representation/results/2026-12-27-e1345a6/report.md) | Waymark 0.40.1 搭配 Chrome 161 时，快照列出了全部 14 个操作目标，但任务需要的 67 条信息只包含 8 条。再按预先约定的方式读取正文，才集齐 67 条。 | 只测了 6 个本地静态页面。完整快照的 token 总量高于原始 HTML。这里只检查信息有没有出现，没测任务成功率或总成本。 |
| [Waymark Range 靶场](docs/profiles.zh-CN.md#自己选设备以及什么时候换) | 改报另一张显卡的名称时，测试页在 6 次访问中都发现浏览器函数被替换了。用本机显卡名称时，发现 0 次。 | 样本很小，只检查这一项变化，不能据此预测实际网站会怎么判断。 |

## Waymark Range 靶场

配套开源的 [Waymark Range](https://github.com/guangxiangdebizi/waymark-range) 包含测试网站和分析工具。让普通 Chrome 和 Waymark 做相同的任务，就能从网站一侧对比浏览器信息和输入过程。根据上面的显卡测试，Waymark 从 0.38.0 起让新账号默认沿用本机显卡名称。每次改完再跑同一组任务，就能检查老问题有没有重现。

## 使用边界与注意事项

- 只操作自己的账号或获准使用的账号，只采集允许使用的公开数据。遵守网站规则和访问频率限制。设置设备信息和代理也不能保证匿名。网站可能要求登录、改版或拒绝自动化访问。结果不完整时要查原因，重要操作要到网站上确认。
- 控制接口默认监听 `127.0.0.1`。**本机程序默认有全部权限。** 可以[启用令牌](docs/access.md)限制访问。AI 客户端可能把页面文字和截图发给模型服务商。[本机操作记录](docs/local-data.zh-CN.md)也可能包含自动截图。把 `audit.captureScreenshots` 设为 `false` 可以关闭自动截图。
- 把 `safety.mode` 设为 `review-writes`，Waymark 识别出提交操作时会[先请你确认](docs/shared-control.md)。有些网站点一个普通按钮就会保存或提交。付款、发布、删除时请亲自核对。

<details>
<summary><b>各平台测到了哪一步</b></summary>

[CI 配置](.github/workflows/ci.yml)在 Linux 和 Windows 上跑应用单元测试，在 Linux、macOS 和 Windows 上跑 Chrome 测试。Linux 还用虚拟显示器运行 Electron，重放接管演示。macOS 包含桌面应用的启停、下载和 AI 操作记录，macOS 的单元测试[每周单独跑一次](.github/workflows/macos-unit.yml)，其中少数还没通过，[都公开列着](https://github.com/guangxiangdebizi/waymark-browser/issues?q=is%3Aissue+is%3Aopen+label%3A%22platform%3A+macos%22)。Windows 上的 Electron 测试覆盖启动和外部协议。

[发布流程](.github/workflows/release.yml)只在 Linux 上记录构建、静态检查和单元测试。没有额外记录时，macOS、Windows 和 Linux 桌面交互仍属于未验证项。这个版本[实际跑了哪些检查](docs/release-verification.md)，要看[发布时的验证记录](https://github.com/guangxiangdebizi/waymark-browser/releases/download/v0.46.0/release-evidence.md)。[测试计划](scripts/release-checks.json)也没有覆盖真实手机、Windows 10、ARM 版 Windows 和 Linux，以及真实网站上的实际账号。

启动 Waymark，等 AI 空闲后，运行 `waymark verify --offline --report-dir ./verify`，可以重放接管过程，检查本机访问限制。检查账号隔离需要两份配置。没能验证的项目列在 `not_verified` 里。

</details>

[参与贡献](CONTRIBUTING.zh-CN.md) · [更新日志](CHANGELOG.md) · [MIT 许可证](LICENSE)
