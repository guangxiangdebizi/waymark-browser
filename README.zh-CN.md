<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
<div align="center">

<img src="docs/images/logo.svg" width="76" alt="Waymark Browser">

# Waymark Browser

**给 Claude Code / Codex 用的、人可以随时接手的开源桌面浏览器**

Agent 在真实窗口里操作网页。<br>
按一下「暂停 AI」就能接过同一个标签页，改完再交回；事后按 Agent → 会话 → 标签 → 步骤，查到它每一步做了什么、依据的是哪一版页面快照。

[![PyPI](https://img.shields.io/pypi/v/waymark-browser.svg?color=5b5bd6)](https://pypi.org/project/waymark-browser/)
[![CI](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml/badge.svg)](https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2b7489)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A5%2022-3c873a)](https://nodejs.org)
[![Languages](https://img.shields.io/badge/%E7%95%8C%E9%9D%A2-8%20%E7%A7%8D%E8%AF%AD%E8%A8%80-555)](docs/localization.md)

[English](README.md) · **简体中文**

[为什么是 Waymark](#为什么是-waymark) · [桌面工作台](#桌面工作台与控制台) · [实测数据](#实测数据) · [快速开始](#快速开始) · [MCP 与命令行](#mcp-与命令行) · [配置与架构](#配置与架构) · [安全与合理使用](#安全与合理使用)

</div>

<p align="center">
  <img src="docs/images/handoff-4steps-zh.png" width="920" alt="Windows 上的四步：Claude Code 填本地模拟工单，标签页带 AI 标记；人暂停 AI，它的下一次写入被拒绝；人在同一个标签页把严重程度改为中；再在管理中心里找到填写步骤、依据快照和 SHA-256">
</p>
<p align="center"><sub>真实窗口里的四步协作：Claude Code 填本地模拟工单 → 点「暂停 AI」拒绝其后续写入 → 你在同一个标签页修改内容 → 事后在溯源账本里查到完整步骤、依据快照与 SHA-256。</sub></p>

```bash
pip install waymark-browser && waymark setup && waymark start
waymark demo        # 打开一张本地模拟 QA 工单，由脚本 Agent 填写，你来接手
```

<p align="center">
<a href="docs/quickstart/README.zh-CN.md#运行本地-demo"><b>▶ 运行本地 Demo</b></a> ·
<a href="docs/quickstart/windows-claude-code.zh-CN.md">Windows + Claude Code</a> ·
<a href="docs/quickstart/windows-codex.zh-CN.md">Windows + Codex</a> ·
<a href="docs/quickstart/macos-claude-code.zh-CN.md">macOS + Claude Code</a> ·
<a href="docs/quickstart/macos-codex.zh-CN.md">macOS + Codex</a>
</p>

---

## 为什么是 Waymark

- **自动化优先 → AI 其次 → 人工兜底**：鼠标轨迹、拟人打字、等待稳定、隔离剪贴板和本地 `ddddocr` 验证码识别全部在浏览器本地完成，不花模型 Token。AI 只做需要判断的事，前两层都搞不定时再叫你。
- **多引擎路由与干净的协议兼容层**：Electron 主窗口之外，可按 Profile 或域名规则并行驱动原生 Chrome、Edge、Chromium 与 Firefox，经零 `Runtime.enable` 协议代理（`StealthCdpProxy`）运行，并支持 `batch` / `expect` 零 DOM 变更精准定位。
- **为多 Agent 并发与多账号隔离而生**：Claude Code、Codex、Cursor 和本地脚本同时共用一个浏览器。每个 Profile 独立隔离 Cookie、存储与静态代理/PAC 规则，底层以 `InputLanes`、`NavigationGate`、引擎分片和三阶段资源自愈保障高并发不卡顿。
- **自动化层的每个环节都可插拔**：鼠标轨迹、打字节奏、操作节奏、空闲行为、验证码 OCR、剪贴板，以及 v0.10 新增的小模型插槽（内容/风控判别器、策略小模型）均可热插拔 JS/Python 实现，并支持导出脱敏 SFT/DPO 轨迹数据。
- **全链路可追溯 + 自适应工作台**：每一步点击、填写和读取都记录执行者、能力插件版本与依据快照 SHA-256。内置**极简托管 / 标准工作台 / 高并发舰队**三档预设，也能让 AI 通过 `ui_config` 工具实时免刷新定制界面。
- **数据留在本地 · MIT 开源**：完全运行在你自己的电脑上，控制接口仅监听 `127.0.0.1`，网页内容统一用带随机 nonce 的不可信数据标记包裹，账号与会话完全由你自己掌控。

<details>
<summary><b>和 Playwright MCP、browser-use、云端 Agent 浏览器比</b></summary>

<br>

| | Playwright MCP / DevTools | browser-use | 云端 Agent 浏览器 | **Waymark Browser** |
|---|---|---|---|---|
| **人机接管** | 无头或抢焦点冲突 | 手动暂停，无统一驾驶舱 | 远程视频流，高延迟 | **原生桌面窗口 · 暂停 AI 租约 · 同标签无缝接手** |
| **Token 成本** | 每步整页快照/DOM | 截图 + DOM 循环 | 远端循环 | **增量 `snapshot`/`read`、`batch`/`expect`、蒸馏 `scripts`（最高降 98% Token）** |
| **本地自动化层** | 瞬移点击、0ms 键入 | 程序化输入 | 厂商黑盒 | **可插拔拟人轨迹、打字、节奏、空闲游走与多帧 `ddddocr`，零 Token 消耗** |
| **多 Agent 溯源** | 无 | 单 Agent 日志 | 云端日志 | **按 Agent / 会话 / 标签页溯源，附快照 SHA-256 与数据面板** |
| **多引擎与隔离** | 单浏览器上下文 | 单 Chromium | 厂商云 Chrome | **Electron + Chrome / Edge / Chromium / Firefox · 独立 Profile 与静态代理/PAC** |
| **数据在哪** | 本地 | 本地 | 厂商云端 | **100% 留在你本机 · MIT 开源** |

<sub>对比基于各项目公开默认形态，Waymark 为独立开源项目。</sub>

</details>

---

## 桌面工作台与控制台

Waymark 由**原生桌面浏览器窗口**（完整标签栏、地址栏、实时 AI 侧栏、外置引擎协同镜像与悬浮接管条）和 `/home` **多 Agent 控制台**组成，支持 **8 种界面语言**（English、简体中文、日本語、한국어、Español、Français、Deutsch、Português）与浅色/深色主题。

<table>
  <tr>
    <td width="50%"><img src="docs/images/v010/zh/console-home.png" alt="控制台主页：进行中的 AI 任务、节省时间与 Token 概览，以及需要你处理的接管卡片"></td>
    <td width="50%"><img src="docs/images/v010/zh/console-history-dark.png" alt="深色模式任务历史：统一追踪 Claude Code、Codex、Cursor 和 VS Code 的所有任务，支持一键存成技能"></td>
  </tr>
  <tr>
    <td><sub><b>主页与人工接管</b>：一眼看清正在跑的 AI 任务、节省的 Token，遇到验证或确认时直接点「我来处理 / 完成」。</sub></td>
    <td><sub><b>深色模式 · 多 Agent 历史</b>：集中检索各路 AI 做过的每件事，跑通的流程一键「存成技能」复用。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/v010/zh/console-insights.png" alt="数据面板：AI 步骤数、动作成功率、往返与节省 Token 估算、本地零 Token 自动化统计与活跃热力图"></td>
    <td width="50%"><img src="docs/images/v010/zh/console-settings.png" alt="自适应界面设置：极简托管、标准工作台、高并发舰队三档预设，工具栏形态与多窗口焦点保护"></td>
  </tr>
  <tr>
    <td><sub><b>数据面板</b>：统计动作成功率、往返与节省 Token 估算、本地零 Token 自动化计数以及活跃时段热力图。</sub></td>
    <td><sub><b>界面模式与多端适配</b>：一键切换极简/标准/高并发舰队预设、保护当前焦点不被后台 AI 抢占，也支持 AI 对话式实时改布局。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/v010/zh/console-plugins.png" alt="自动化插件：可热切换的鼠标轨迹、键盘输入、操作节奏、空闲行为、验证码识别和剪贴板插槽"></td>
    <td width="50%"><img src="docs/images/main.png" alt="桌面浏览器窗口：真实网页标签与右侧实时 AI 活动面板、暂停 AI 按钮"></td>
  </tr>
  <tr>
    <td><sub><b>可插拔自动化插件</b>：在界面里随时把鼠标、打字、节奏、空闲、OCR、剪贴板切换成你自己的 JS 或 Python 模型。</sub></td>
    <td><sub><b>原生桌面外壳 + 实时侧栏</b>：边看 AI 操作网页边追踪每一步，随时按「暂停 AI」收回全部控制权。</sub></td>
  </tr>
</table>

<p align="center"><sub>控制台截图展示 v0.10.0 真实界面（运行于内置示例数据 <code>/home?mock=1</code>）。</sub></p>

<details>
<summary><b>1. 自动化优先 → AI 其次 → 人工兜底（含多帧动态验证码）</b></summary>

<br>

大多数 AI 浏览器把每次等待、滚动和重试都丢给大模型。Waymark 在大模型前面加了一层**确定性的本地自动化层**：

| 层级 | 谁来做 | 负责什么 |
|---|---|---|
| **1. 自动化** | 浏览器本地完成，0 Token | 贝塞尔鼠标轨迹、拟人打字、页面稳定等待、滚入视野、隔离剪贴板、本地 `ddddocr` 识别文字/动态/滑块/点选验证码、结构化 OTP 与风控区分 |
| **2. AI** | 你的 Agent，受重试预算约束 | 只做真正需要判断的决策：点哪个元素、填什么内容，以及处理本地 OCR 没清掉的验证 |
| **3. 人工** | 仅前两层都放弃时叫你 | 困难验证码、账号登录、敏感提交确认；接管期间自动冻结该标签写入，你点「完成」后从断点继续 |

**不止一张静态图的验证码**：滑块缺口往往按住把手才出现、点选提示逐字轮播、动态字符逐帧闪现。Waymark 会按需连续抽帧——模拟人手按住滑块对比前后画面找缺口、按停顿切分轮播提示顺序、将闪现帧合成单图，再分别送入 `ddddocr` 的 `classification` / `detection` 与图形兜底；拖动先快后慢、微冲过缺口几像素再回拉。账本只记录抽帧数与方法，绝不记录答案。

</details>

<details>
<summary><b>2. 可插拔能力插槽与小模型生态</b></summary>

<br>

自动化层的每个环节都是独立**能力插槽**，带内置默认实现，也可替换成你自己的 JS 模块或任意语言外部进程（Python / Rust / Go 等）。插件只算结果（给坐标算路径、给图片出文字），真正执行的是浏览器，因此插件接触不到 Cookie 和 DOM；插件报错或超时自动回退内置实现。

| 插槽 | 内置实现 | 可以换成 |
|---|---|---|
| **鼠标轨迹** | 贝塞尔曲线轨迹 | [最小加加速度 + 费茨定律](examples/plugins/pointer-minimum-jerk.mjs)、[Python WindMouse](examples/plugins/pointer_model.py) 或你用真人数据训练的模型 |
| **键盘输入** | 五档拟人打字（按键按下时长、参差间隔、词间停顿、偶发错字回改） | 自定义打字节奏模型、`action.keyboard.burst` 或 `action.keyboard.fast` |
| **操作节奏** | 拟人反应与阅读窗口（仅当 AI 回复快于真人时补齐） | [固定思考时间](examples/plugins/pacing-fixed.mjs)或自定义反应模型 |
| **空闲行为** | 自适应阅读、停顿、滚屏与安全浏览（AI 下一步前完整复原；结账/登录/表单/保护站一律不离开） | [逐行阅读](examples/plugins/idle-reader.mjs)或 `idle.drift`（只悬停不点击） |
| **验证码 OCR** | 本地 `ddddocr` 工作进程（按需预热、空闲自动释放内存） | [任意外部 OCR 或微调模型](examples/plugins/ocr_solver.py) |
| **剪贴板** | 会话内隔离虚拟剪贴板（不碰系统剪贴板） | 一键切系统全局剪贴板或自定义提供器 |
| **小模型插槽（v0.10）** | 规则/启发式默认实现 | [内容判别器](examples/plugins/content-discriminator.mjs)、[风控判别器](examples/plugins/risk-discriminator.mjs)、[策略小模型](examples/plugins/browser-policy-slm.py)，配合 `traces` 导出脱敏 SFT/DPO 数据 |

插件开发规范见 [docs/plugins.md](docs/plugins.md)。

</details>

<details>
<summary><b>3. 多引擎路由、独立 Profile 与静态代理规则</b></summary>

<br>

- **动态多引擎池**：可为单个 Profile 或指定域名规则配置 **Electron**、原生 **Chrome**、**Edge**、**Chromium** 或 **Firefox** 并行运行。
- **零 `Runtime.enable` 协议代理（`StealthCdpProxy`）**：在 Chromium 系引擎上阻断控制台调用栈探针，同时完整保留 Playwright 操作、跨源 iframe 与本地大文件零拷贝上传。
- **多账号 Profile 隔离**：在设置里声明多个命名 Profile，同一网站多账号并排登录，Cookie、`localStorage`、IndexedDB、缓存、Service Worker 与各 Profile 静态代理（`http://` / `https://` / `socks5://` / `direct` / `system`）或按域名 PAC 规则互不干扰；走代理的 Profile 自动启用 WebRTC 防泄漏（`disable_non_proxied_udp`）。
- **开源版边界说明**：本开源版保留静态/手动代理配置，**不包含**多代理订阅池托管、出口健康自动轮换与每 Profile 设备指纹伪装——所有 Profile 均呈现宿主机真实浏览器环境。详见 [docs/profiles.zh-CN.md](docs/profiles.zh-CN.md) 与 [docs/proxy.zh-CN.md](docs/proxy.zh-CN.md)。

</details>

<details>
<summary><b>4. 高并发壳层、自适应界面与三阶段资源自愈</b></summary>

<br>

- **30 Agent 并发不卡顿**：单标签 `InputLanes` + 共享焦点/剪贴板通道、按桶公平排队的 `NavigationGate`、commit 优先的 `ReadinessWaiter`、防崩溃异步批量 `AuditWriter`、`LaunchGate` 限流冷启动、`userDataLock` 目录互斥锁，以及可选多进程引擎分片（`engine.shards`）。
- **三阶段资源自愈**：后台 `ResourceReconciler` 自动清理孤儿页和 DevTools 目标（阶段 1）、将泄漏 Profile 回收为休眠标签（阶段 2）、重启超预算分片（阶段 3）；也可随时手动 `waymark profiles --park NAME` 休眠空闲 Profile，下次读取自动唤醒。
- **自适应界面与零隐私优化建议**：三档预设（**极简托管 / 标准工作台 / 高并发舰队**）、模块按需开关、多窗口焦点保护，并支持通过 `ui_config` MCP 工具对话式免刷新修改界面。本机零隐私习惯统计仅计数按钮点击（绝不记录网址、标题或正文），用于主动提示收起闲置面板。

</details>

<details>
<summary><b>5. 桌面受保护登录、外置协同与多 Agent 溯源</b></summary>

<br>

- **桌面受保护登录（`passwords`）**：可选启用的本地密码本，使用操作系统密钥保护（DPAPI / Keychain / libsecret）加密存储，严格核对 Profile、来源与同源 POST 登录表单后一次性提交——Agent 永远拿不到明文密码。详见 [docs/protected-login.zh-CN.md](docs/protected-login.zh-CN.md)。
- **外置引擎协同镜像与签名交还**：外置 Chrome/Edge 标签可在主窗口里实时镜像预览并通过悬浮条人工接管；也支持宿主编排器使用 Ed25519 签名回传交还事件（[docs/host-login.md](docs/host-login.md)）。
- **每一步都查得到谁干的**：按显式声明、MCP `clientInfo` 或环境变量识别 Claude Code、Codex、Cursor、WorkBuddy 与脚本，绝不靠猜。打开 `/agents`（Ctrl+Shift+M）或 `/insights`（Ctrl+Shift+D）按 Agent → 会话 → 标签页 → 步骤追踪每一步截图与依据快照（[docs/provenance.md](docs/provenance.md)）。

</details>

---

## 实测数据

### 1. 公开 AI Agent 检测器实测（AgentShield · IEEE S&P 2027）

[AgentShield](https://arxiv.org/abs/2610.41181)（IEEE S&P 2027）通过填表行为特征识别浏览器 Agent。我们用同一模型（DeepSeek V4.1 Flash）分别经由 `browser-use` 和 Waymark 跑论文原文任务（每种表单 10 次），并用论文自带检测器打分（**0 = 真人**，**1 = 自动化**）：

| 指标 | 真人（论文） | browser-use | Waymark 0.4.0 | Waymark 0.5.0 |
|---|---:|---:|---:|---:|
| 简单表单检测得分 | 0.03 | 1.00 | **0.00** | **0.00** |
| 动态表单（22 个逐个出现字段）得分 | 0.04 | 0.96 | **0.05** | **0.13** |
| 按键时长 / 每会话鼠标移动（动态表单） | 108 ms / 175 | 11 ms / 0 | 121 ms / 172 | 115 ms / 151 |
| 反应时间中位数（动态表单） | 3.3 s | 4.8 s | 8.1 s | 6.6 s |

<sub>所有 Waymark 会话均成功提交；与真人的剩余反应差距主要来自 LLM 往返耗时。完整方法与原始日志见 [docs/benchmark-agentshield.md](docs/benchmark-agentshield.md)。</sub>

### 2. Token 节省消融基准（`npm run bench:tokens`）

基于仓库内多步操作消融基准实测（[benchmarks/tokens/results.json](benchmarks/tokens/results.json)）：

| 档位 | 模式 | 工具调用数 | 响应字符数 | 估算 Token | 相对 L0 降幅 | `data-agent-ref` DOM 修改数 | 总耗时 |
|---|---|---:|---:|---:|---:|---:|---:|
| **L0** | 每步全量快照/读取 | 16 | 40,501 | 10,126 | — | 22 | 22.7 s |
| **L1** | 增量差分（`since` / `ifNoneMatch`） | 16 | 21,896 | 5,474 | **−45.9%** | 22 | 17.9 s |
| **L2** | 零 DOM 定位 + `batch` + `expect` | **2** | 824 | **206** | **−98.0%** | **0** | **10.3 s** |
| **L3** | 蒸馏声明式 `scripts` 回放 | **2** | 874 | **219** | **−97.8%** | **0** | 11.1 s |

---

## 快速开始

需要 **Node.js 22+** 和 **Python 3.9+**，任选一种方式启动：

```bash
# 方式一：pip 安装 CLI + 本地 ddddocr（推荐）
pip install waymark-browser
waymark setup          # 用 wheel 内置源码构建 App 到 ~/.waymark/app
waymark start          # 打开桌面窗口；MCP 地址 http://127.0.0.1:9510/mcp
```

```bash
# 方式二：npx 一条命令自动装好并启动
npx waymark-browser
```

```bash
# 方式三：从源码运行
git clone https://github.com/guangxiangdebizi/waymark-browser.git && cd waymark-browser
npm ci && npm run app
```

启动后运行 `waymark demo`，即可在本地假数据页面上体验 Agent 自动填表 + 一键暂停接管 + 溯源校验，无需登录任何账号。

<details>
<summary><b>🔌 接入 Claude Code、Codex、Cursor 或任意 stdio MCP 客户端</b></summary>

<br>

**Claude Code（HTTP）：**

```bash
claude mcp add --transport http waymark http://127.0.0.1:9510/mcp
```

**Codex（`~/.codex/config.toml`）：**

```toml
[mcp_servers.waymark]
url = "http://127.0.0.1:9510/mcp"
```

**Cursor / Claude Desktop / 仅支持 stdio 的客户端：**

```json
{ "mcpServers": { "waymark": { "command": "waymark", "args": ["mcp", "--autostart"] } } }
```

**Windows 备用写法（若智能应用控制拦截 `waymark.exe`）：**

```json
{ "mcpServers": { "waymark": { "command": "python", "args": ["-m", "waymark_browser", "mcp", "--autostart"] } } }
```

<sub>macOS 从程序坞启动的应用读不到 shell 的 `PATH`，stdio 配置里请填 `which waymark` 输出的完整路径。</sub>

</details>

<details>
<summary><b>🌏 中国大陆网络、Windows、macOS 与无头 Linux 提示</b></summary>

<br>

- **中国大陆网络**：可用清华 PyPI 镜像安装 CLI：
  ```bash
  pip install -i https://pypi.tuna.tsinghua.edu.cn/simple waymark-browser
  python -m waymark_browser setup
  python -m waymark_browser start
  ```
  wheel 已内置 App 源码（无需从 GitHub 克隆，除非手动传 `--ref`）。若 npm 依赖或 Electron 下载失败或连续 60 秒无进展，`waymark setup` 会自动切到 `npmmirror` 重试。
- **Windows**：若智能应用控制拦截 `waymark.exe`，所有子命令均可用 `python -m waymark_browser <命令>` 替代，无需关闭系统安全策略。若 Electron 下载受阻，可在 PowerShell 中先设置 `$env:ELECTRON_MIRROR` 再运行 setup。
- **macOS（Apple Silicon / Intel）**：先装 Node.js 22+（`brew install node`），再通过 `pipx install waymark-browser` 或 venv 安装 CLI。若 python.org Python 报 `CERTIFICATE_VERIFY_FAILED`，运行一次 `Install Certificates.command`。快捷键使用 Command（`⌘T`、`⌘W`、`⌘L`、`⌘[`、`⌘]`、`⇧⌘B`）；Agent 全选请传 `ControlOrMeta+A`。
- **无头 Linux 服务器**：桌面模式请使用 `xvfb-run -a waymark start --foreground`；或直接运行 Chromium 服务模式（`npm run server`，对照见[桌面应用与 Chromium 服务](docs/quickstart/README.zh-CN.md#桌面应用与-chromium-服务)）。

</details>

---

## MCP 与命令行

同时提供 **MCP 接口**（`http://127.0.0.1:9510/mcp` 或 stdio 桥接）与**命令行工具 / Python SDK**（`from waymark_browser import WaymarkClient`）。

<details>
<summary><b>⌨️ 常用命令行与 PowerShell 技巧</b></summary>

<br>

```bash
waymark open https://example.com                      # 打开新标签页 -> tab 2
waymark snapshot 2                                    # 提取可交互元素与 ref（e1, e2...）
waymark click 2 e1
waymark fill 2 e4=Tom e5=tom@example.com
waymark read 2 --limit 2000 --offset 0 --grep price   # 分段读取或按关键词筛选
waymark screenshot 2 --out page.png --max-width 1200  # 经 HTTP 取回截图
waymark download 2 e9 --out .                         # 下载并按 SHA-256 校验落盘
waymark auth github.com x.com                         # 实时核验登录态（绝不输出 Cookie 值）
waymark profiles                                      # 查看全部 Profile、引擎与代理路由
waymark profiles --configure work --proxy direct      # 在线热更新 Profile 代理/引擎
waymark profiles --park work                          # 休眠空闲 Profile 释放内存
waymark passwords                                     # 查看/切换桌面受保护密码本开关
waymark sessions --of codex                           # 按 Agent 与会话回看操作记录
waymark stats                                         # 查看自动化统计、Token 估算与优化建议
waymark pause / waymark resume                        # 暂停或恢复 AI 操作租约
```

**Windows PowerShell 顺手写法**：
- 所有控制台统一输出 UTF-8（下游按 GBK/cp1252 解码时加 `--ascii` 或 `WAYMARK_ASCII=1`）。
- 免去嵌套 JSON 引号转义，直接传 `key=value` 或文件：
  ```powershell
  waymark call wait page=2 ms=6000
  waymark call act kind=fill fields.e4=Tom fields.e5=tom@example.com
  waymark call read page=2 grep==2026                 # == 强制按字符串传
  waymark type --ref e4 --text-file message.txt       # 兼容 UTF-8 与 PowerShell UTF-16（- 读 stdin）
  waymark batch --file steps.json
  ```
- **更新后怀疑有两个 Waymark？** 运行 `waymark doctor --mcp-endpoint http://127.0.0.1:9510/mcp` 只读检查 CLI 与 MCP 是否连到同一进程。
- **退出码**：`2` 参数错误或无标签 · `4` 用户已暂停 · `5` 标签已关闭 · `6` ref 失效 · `7` 连接断开或引擎繁忙 · `1` 其他失败。

完整 CLI 与 Python SDK 说明见 [`cli/README.md`](cli/README.md)。

</details>

<details>
<summary><b>🧰 完整 MCP 工具列表（25+ 工具）</b></summary>

<br>

| 分类 | 工具 | 说明 |
|---|---|---|
| **导航与标签** | `tabs` | `list` / `new` / `active` / `close`，支持 `mine: true` 与 `profile` 过滤 |
| | `navigate` | `url` / `back` / `forward` / `reload`，自动附带验证检测结果与 Profile 路由 |
| | `tab_groups` | 列出、重命名、改色、折叠/展开任务标签组及移入/移出标签 |
| | `windows` | 列出、新建与关闭当前任务拥有的桌面窗口（桌面模式） |
| | `history` | 按标题、URL 或时间范围检索记录的 HTTP(S) 访问历史 |
| **页面感知** | `snapshot` | 可见可交互元素与 `e1`/`e2` ref、图标语义推断、iframe 元素及增量 `{since}` |
| | `read` | 类型化正文/HTML 读取，支持 `offset`/`limit`、`grep`、`{ifNoneMatch}` 与结构化结果分类 |
| | `diff` | 对比当前与上次快照，仅返回新增/删除/变化行 |
| | `grep` | 在快照（`over: "ax"`，保留 ref）或正文（`over: "content"`）中检索 |
| | `screenshot` | 保存或内联返回 PNG/JPEG 截图，支持 `maxWidth` 与 `fullPage` |
| **动作与编排** | `act` | `click` / `fill` / `select` / `type` / `paste` / `copy` / `press` / `scroll` / `hover` / `drag`，零 DOM 定位 + 操作后变化摘要 |
| | `batch` | 单次往返串联多步微操作并内联 `expect` 断言 |
| | `scripts` | 保存、列出与回放蒸馏后的声明式脚本（`L3` 极低 Token 执行） |
| | `wait` | 等待 `text` / `noText` / `selector` / `url` 或固定时长（上限 30 秒） |
| | `upload` / `download` / `pdf` | 受限目录文件上传（`uploads.allowedRoots`）、带 Cookie 的 SHA-256 校验下载与 PDF 导出 |
| | `evaluate` | 在页面执行 JS（默认关闭，需所有者显式开启） |
| **认证、配置与验证** | `profiles` | 查看、在线热更新（`action: "configure"`）或休眠（`action: "park"`）隔离 Profile |
| | `cookies` / `auth_status` | 按 Profile 导入导出 Cookie、只读复用本地浏览器 Cookie，及不暴露值的登录态核验 |
| | `challenge` | 查看或推进「本地 OCR → AI → 人工」验证处理任务 |
| **观测与生态** | `name_session` / `whoami` | 标记会话名称（`agent` / `session` / `window`）并查询当前身份归因 |
| | `audit` / `stats` / `report_usage` | 查询溯源账本与依据快照、统计自动化与 Token 节省、上报模型真实消耗 |
| | `save_skill` / `list_skills` / `mark_skill_run` | 将可复用网页流程保存为 `skills/<name>/SKILL.md` 并统计复用次数 |
| | `capabilities` / `plugins` / `traces` | 查看/切换能力插槽提供器，导出脱敏 SFT/DPO 交互轨迹 |
| | `ui_config` | 免刷新读取或调整自适应界面预设、功能模块与排版布局 |

</details>

---

## 配置与架构

配置按固定优先级合并：模式默认配置 → 共享 `config/local.json` → 运行时 `settingsFile` → 环境变量。

<details>
<summary><b>🏗️ 整体架构</b></summary>

<br>

```text
AI Agent（Claude Code / Codex / Cursor / CLI）
   │  MCP over HTTP（127.0.0.1:9510/mcp）或 stdio 桥接
   ▼
Waymark Runtime ──────────────────────────────────────────────────────────┐
   ├── BrowserRuntime    快照、零 DOM 定位、InputLanes、NavigationGate、   │
   │                     暂停租约、三阶段 ResourceReconciler               │
   ├── ExternalEngines   Electron WebContentsView + Chrome / Edge /       │
   │                     Chromium / Firefox（经 StealthCdpProxy）          │
   ├── ChallengeBroker   结构化识别 → 本地 ddddocr → AI 预算 → 人工接管    │
   ├── Capability Slots  鼠标 · 键盘 · 节奏 · 空闲 · OCR · 剪贴板 ·        │
   │                     小模型判别器（热插拔插件）                        │
   ├── AuditWriter       防崩溃异步 events.jsonl + 快照 SHA-256 存证       │
   └── Console & Shell   /home · /agents · /insights · 自适应界面 SSE     │
                                                                          ▼
                                               原生桌面窗口 或 多分片无头服务
```

设计文档：[架构设计](docs/architecture.md) · [桌面端说明](docs/desktop-app.md) · [内存与自愈](docs/memory.md) · [灰度路由](docs/rollout-routing.md) · [设计评审](docs/design-review.md)。

</details>

<details>
<summary><b>⚙️ 配置文件层级、免拟人站点与环境变量</b></summary>

<br>

| 配置项 | 所在位置 |
|---|---|
| 端口、默认 Profile、审计目录 | 桌面端 `config/electron.json` · Chromium 服务 `config/development.json` |
| 两端共享的个人覆盖项（OCR 预算、节奏、审计截图、`uploads.allowedRoots`） | `config/local.json` |
| 运行时设置（当前插件、Profile 与代理、界面预设、首页快捷入口） | 桌面端 `data/electron-settings.json`（自动回退读 `data/settings.json`） · 服务端 `data/settings.json` |
| 常用环境变量 | `WAYMARK_PORT` · `WAYMARK_CONFIG` · `WAYMARK_PYTHON` · `WAYMARK_CHROME` · `WAYMARK_ELECTRON_ARGS` · `WAYMARK_LANG` |

**自有站点快速输入**（默认全站拟人打字；对没有风控校验的内部站点可列 URL 子串或 `/regex/` 切换快打）：

```json
{ "browser": { "fastInputSites": ["intranet.example.com", "/^http:\\/\\/localhost:3000\\//"] } }
```

**首页快捷入口**（写入 `data/settings.json`）：

```json
{ "home": { "quickLinks": [{ "name": "文档", "url": "https://docs.example.com", "color": "#0c8484" }] } }
```

</details>

---

## 安全与合理使用

- **仅监听本机回环**：控制与 MCP 接口只绑定 `127.0.0.1`，并拒绝跨站及非 JSON 写请求，外部网页无法篡改浏览器设置。
- **页面内容只当数据**：所有来自网页的工具输出均用带随机 nonce 的 `UNTRUSTED_PAGE_CONTENT` 标记包裹；密码框内容不进快照，填写值与 OCR 答案不落账本。
- **控制权始终在你手里**：随时在窗口里点「暂停 AI」（或执行 `waymark pause`），AI 的一切读写都会立即被拒绝，直到你恢复。
- **遵守目标站点条款**：Waymark 旨在把你从有权自动化的重复劳动里解放出来。本地 OCR 与拟人输入用来提升自动化一致性，均不保证通过任何站点的风控；`resolved_unverified` 仅表示验证环节结束，业务结果仍需确认。

<details>
<summary><b>🔒 本地数据边界、受保护登录与清理方式</b></summary>

<br>

- Waymark 产生的所有数据（Profile、溯源账本、可选截图、本机界面计数）均保存在本地。具体路径和彻底删除方法见 [docs/local-data.zh-CN.md](docs/local-data.zh-CN.md)。
- 桌面受保护登录默认关闭，启用后凭据经系统密钥封装存储，不向 CLI/MCP/日志输出明文，表单或域名不匹配时默认拒绝（[docs/protected-login.zh-CN.md](docs/protected-login.zh-CN.md)）。
- 文件上传严格限制在 `uploads.allowedRoots` 之内；下载文件自动计算 SHA-256、绝不自动打开，并支持接入本地扫描器隔离高危文件（[docs/downloads.md](docs/downloads.md)、[docs/security.md](docs/security.md)）。

</details>

---

## 一起构建

Waymark Browser 以 MIT 协议开源，欢迎一起打磨：

1. **试用反馈**：跑一遍 `waymark demo`，卡住或不顺手的地方欢迎提交[试跑回报](https://github.com/guangxiangdebizi/waymark-browser/issues/new?template=trial-report.yml)。
2. **开发插件**：用 JS 或 Python 接入自己的轨迹、打字、节奏、空闲、OCR 或小模型插件（[docs/plugins.md](docs/plugins.md)）。
3. **参与代码**：查看[路线图](ROADMAP.zh-CN.md)与 [`good first issue`](https://github.com/guangxiangdebizi/waymark-browser/labels/good%20first%20issue)，贡献指引见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。

感谢 @boommelon 和 @kadou111 提交的 issue 与修复思路。

<details>
<summary><b>🛠️ 开发与测试命令</b></summary>

<br>

```bash
npm ci
npm run build && npm run lint:arch && npm run lint:size
npm test                           # TypeScript 单元测试
npm run app                        # 启动桌面版
npm run test:electron:isolated     # 隔离 Electron MCP 端到端测试
npm run test:profiles              # 多 Profile 与代理路由 E2E
npm run bench:tokens               # 复现 L0–L3 Token 消融基准
cd cli && python -m unittest discover -s tests -v
```

</details>

---

[更新日志](CHANGELOG.md) · [CLI 与 SDK](cli/README.md) · [插件开发](docs/plugins.md) · [多配置隔离](docs/profiles.zh-CN.md) · [代理配置](docs/proxy.zh-CN.md) · [受保护登录](docs/protected-login.zh-CN.md) · [本地数据说明](docs/local-data.zh-CN.md) · [MIT 协议](LICENSE)
