<!-- mcp-name: io.github.guangxiangdebizi/waymark-browser -->
<p align="center"><img src="docs/images/logo.svg" width="72" alt="Waymark"></p>

<h1 align="center">Waymark Browser</h1>

<p align="center"><b>给 Claude Code / Codex 用的、人可以随时接手的桌面浏览器。</b><br>
Agent 在真实窗口里操作网页。你按「暂停 AI」接过同一个标签页，改完再交回；事后按 Agent → 会话 → 标签 → 步骤，查到它每一步做了什么、依据的是哪一版页面快照。</p>

<p align="center">
<a href="https://pypi.org/project/waymark-browser/"><img src="https://img.shields.io/pypi/v/waymark-browser.svg" alt="PyPI"></a>
<a href="https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml"><img src="https://github.com/guangxiangdebizi/waymark-browser/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT"></a>
<a href="README.md">English</a>
</p>

<p align="center"><img src="docs/images/handoff-4steps-zh.png" width="860" alt="Windows 上的四步：Claude Code 填本地模拟工单，标签页带 AI 标记；人暂停 AI，它的下一次写入被拒绝；人在同一个标签页把严重程度改为中；再在管理中心里找到填写步骤、依据快照和 SHA-256"></p>

<p align="center">
<a href="docs/quickstart/README.zh-CN.md#运行本地-demo"><b>▶ 运行本地 Demo</b></a> ·
<a href="docs/quickstart/windows-claude-code.zh-CN.md">Windows + Claude Code</a> ·
<a href="docs/quickstart/windows-codex.zh-CN.md">Windows + Codex</a> ·
<a href="docs/quickstart/macos-claude-code.zh-CN.md">macOS + Claude Code</a> ·
<a href="docs/quickstart/macos-codex.zh-CN.md">macOS + Codex</a>
</p>

    pip install waymark-browser && waymark setup && waymark start
    waymark demo        # 打开一张本地模拟 QA 工单，由脚本 Agent 填写，你来接手

Demo 用的是本地假数据页面，不登录任何账号。Waymark 在本地存了什么、怎么删：[docs/local-data.zh-CN.md](docs/local-data.zh-CN.md)。

![Waymark：AI 在浏览 GitHub Trending，右侧面板实时显示每一步](docs/images/main.png)

支持 **English（默认）、简体中文、日本語、한국어、Español、Français、Deutsch、Português**。在 **Settings → Language** 中选择“简体中文”，也可在首页或溯源页切换。语言偏好会保存，重启后仍生效。网页内容、用户输入、原始审计记录及 MCP 字段保持原样；CLI 命令和诊断仍为英文。详见[多语言说明](docs/localization.md)。

## 自动化优先 → AI 其次 → 人工兜底

现在大多数 AI 浏览器的做法是：什么都先丢给大模型，模型搞不定再叫人。可是 AI 调用本身也是成本。每一次截图、重试、"鼠标再往左挪一点"都在花 token、时间和钱。Waymark 在模型前面加了一层**确定性的自动化层**：

| 层级 | 谁来做 | 例子 |
|---|---|---|
| 1. **自动化** | 浏览器自己在本地完成，不花 token | 鼠标轨迹、等待页面稳定、滚动到可见、隔离剪贴板、本地 ddddocr 处理文字、动态、滑块和按顺序点选验证码，验证检测 |
| 2. **AI** | 你的 agent 只做真正需要判断的事，并且有重试预算 | 点哪个元素、填什么内容、处理自动化没搞定的验证 |
| 3. **人工** | 只有前两层都放弃时才叫你 | 难验证码、登录、需要本人确认的操作；接管时页面冻结自动化，完成后从断点继续 |

AI 只需要说一句"点击 e12"，剩下的都是浏览器的事，AI 的上下文也就小得多。

## 自动化层的每个环节都可插拔

自动化层由一组**能力插槽**组成。每个插槽都有内置实现，也可以换成你自己的 JS 模块，或任意语言写的外部进程（比如用你自己数据训练的 Python 模型）。侧栏和 API 都能随时切换，溯源记录会写明每次用的是哪个实现、哪个版本。

| 插槽 | 内置实现 | 可以换成 |
|---|---|---|
| **鼠标轨迹**：AI 的每次点击、悬停和空闲游走 | 贝塞尔曲线轨迹 | [最小加加速度 + 费茨定律模型](examples/plugins/pointer-minimum-jerk.mjs)、[Python 写的 WindMouse](examples/plugins/pointer_model.py)、你用真人鼠标数据训练的模型 |
| **键盘输入**：AI 输入的每一个字 | 拟人打字：按键按下时长、参差不齐的间隔、词间停顿、偶尔打错再改 | 你自己的打字节奏模型；更看重速度时用 `action.keyboard.fast` |
| **操作节奏**：AI 的每一步什么时候开始 | 补上真人的反应和阅读时间，只在 AI 回得比人快时才等 | [固定思考时间](examples/plugins/pacing-fixed.mjs)、你自己的反应时间模型 |
| **空闲行为**：AI 思考时指针做什么 | 看新出现的内容、跟着文字读、停顿、点空白处、滚一点再滚回、偶尔点开链接看一眼，AI 下一步之前全部复原 | [逐行阅读](examples/plugins/idle-reader.mjs)；只想悬停用 `idle.drift` |
| **验证码识别**：验证处理链的第一步 | 本地 ddddocr | [外部进程里的任意 OCR 引擎或微调模型](examples/plugins/ocr_solver.py) |
| **剪贴板**：AI 的复制粘贴走哪里 | 会话内隔离剪贴板，可切换到系统剪贴板 | 任何实现了 read / write / 粘贴的提供器 |

很多网站会看输入是*怎么*来的：鼠标轨迹、速度曲线、悬停停留、按键按下时长和节奏。瞬移到按钮正中心的点击、按下 0 毫秒且每秒 60 个字的输入，都和真人完全不像，所以输入行为应该是一个由你掌控的模型，而不是写死的常量。插件只负责计算：给坐标、算路径，给图片、出文字。真正执行的是浏览器，所以插件碰不到页面、Cookie 和 DOM。插件报错或超时会自动退回内置实现，不会让 AI 的操作失败。详见 [docs/plugins.md](docs/plugins.md)。

<p align="center"><img src="docs/images/models.png" width="340" alt="在侧栏为每个插槽选择实现"></p>

## 用公开的 AI Agent 检测器实测

[AgentShield](https://arxiv.org/abs/2610.41181)（IEEE S&P 2027）通过填表行为识别浏览器 Agent。我们让同一个模型（DeepSeek V4.1 Flash）
分别通过 browser-use 和 Waymark 执行论文原文的任务，每种表单各 10 次，再用论文自带的检测模型打分（0 = 真人，1 = 自动化）：

| 表单 | 真人（论文） | browser-use | Waymark 0.4.0 | Waymark 0.5.0 |
|---|---|---|---|---|
| 简单表单 | 0.03 | 1.00 | **0.00** | **0.00** |
| 动态表单（22 个字段逐个出现） | 0.04 | 0.96 | **0.05** | **0.13** |
| 按键时长 / 每会话鼠标移动（动态表单） | 108 ms / 175 | 11 ms / 0 | 121 ms / 172 | 115 ms / 151 |
| 反应时间中位数（动态表单） | 3.3 s | 4.8 s | 8.1 s | 6.6 s |

Waymark 的所有会话都成功提交了表单。0.5.0 没有一个会话的按键时长、鼠标移动或反应时间超出真人范围，反应也更接近真人。
它仍然比真人慢，剩下的差距是 LLM 往返的时间。
方法、注意事项和原始数据见 [docs/benchmark-agentshield.md](docs/benchmark-agentshield.md)（英文）。

## 其他能力

- **能直接用的浏览器窗口。** 标签、地址栏、前进后退、右键菜单、快捷键都正常；AI 打开的标签带 `AI` 角标。
- **给任意 agent 用的 MCP 接口。** 提供 `tabs`、`navigate`、`snapshot`、`read`、`act`、`wait`、`screenshot`、`challenge`、`audit`、`capabilities`（以及默认关闭、需所有者开启的 `evaluate`），Claude Code、Codex、Cursor 等都能接。
- **多个 agent 同时用，每一步都知道是谁做的。** Claude Code、Codex、WorkBuddy、脚本和你可以同时使用 Waymark。每一步都记录是哪个 agent（以及怎么知道的：自报、MCP clientInfo、agent 自己的环境变量、终端）、它的哪个会话和窗口、在哪个标签页里。**管理中心**窗口（Ctrl+Shift+M，`/agents`）按 agent → 会话 → 标签页 → 每一步浏览，带操作后截图和当时依据的快照；agent 打开的标签页直接显示它的名字。详见 [docs/provenance.md](docs/provenance.md)。
- **能指导改进的数据面板。** **数据面板**（Ctrl+Shift+D，`/insights`，`waymark stats`）统计 Waymark 替 agent 做了什么（ddddocr 识别、拟人鼠标轨迹与键入、空闲游走、遇到的验证），对比各 agent 的效率，估算浏览器往返 token 和 Waymark 帮省下的 token（估算值都会标明并给出公式），并给出改进建议：重复快照、可以做成脚本的重复网址和步骤序列、失败集中的站点、慢站点等。
- **不止一张静态图的验证码。** 很多验证码一张截图里看不全答案：滑块缺口要按住把手才出现，点选提示把要点的字一个个轮播，文字验证码像 GIF 一样逐字闪现。Waymark 会为这些验证连续取帧：像人手一样按住滑块，对比按下前后的画面找出拼图块和缺口；按播放顺序拆出提示，并以最长的停顿作为一轮的开头；把逐字闪现的帧合成一张。然后按 ddddocr 各模型要的输入喂进去：`classification` 认字，`detection` 找出要点的字，检测漏掉的再用图形搜索补上。拖动先快后慢，冲过缺口几像素再回拉。账本只记录取了几帧、走的哪种方法，不记录答案。
- **每一步可追溯。** 打开、点击、填写、读取都会写入本地账本：会话、操作前后网址、耗时、用的是哪个能力实现，以及当时依据的页面快照的 SHA-256。在侧栏或 `/audit` 页面点任意一步，能看到 AI 当时操作的是哪个元素。
- **默认输入隔离。** AI 的鼠标键盘事件只发给目标标签，剪贴板走会话内虚拟剪贴板，不影响你同时用电脑。
- **放心的空闲行为。** AI 思考时，指针像一个正在拿主意的人：读一读、停一停、滚一滚，偶尔点开别的页面看一眼。AI 下一步之前全部复原，页面和它离开时一模一样。结账、登录、支付、申请类页面，有未保存内容的表单，以及你自己设的保护站点，空闲行为一律不离开。
- **控制权在你手里。** 点"暂停 AI"后，AI 的所有读写都会被拒绝，直到你恢复。
- **页面内容只当数据。** 页面来源的内容都用带随机 nonce 的标记包起来；密码值不进快照，填写内容和 OCR 答案不进账本。

<table>
<tr><td><img src="docs/images/challenges.png" alt="验证面板"></td><td><img src="docs/images/audit.png" alt="溯源记录"></td></tr>
<tr><td align="center">验证任务：本地 OCR → AI → 你</td><td align="center">完整溯源记录，可搜索、可看每一步详情</td></tr>
</table>

## 快速开始

从源码运行时，见[桌面应用与 Chromium 服务的命令和能力对照](docs/quickstart/README.zh-CN.md#桌面应用与-chromium-服务)。

需要 **Node.js 22+** 和 Python 3.9+。一条命令装好并启动：

```bash
npx waymark-browser                # 第一次运行自动装好命令行、ddddocr 和浏览器，然后启动
```

或者用 pip：

```bash
pip install waymark-browser        # 自带本地 ddddocr 验证码识别
waymark setup                      # 用内置源码构建 App 到 ~/.waymark/app
waymark start                      # 打开浏览器；MCP 地址 http://127.0.0.1:9510/mcp
```

**中国大陆网络：** 可用清华 PyPI 镜像安装 CLI，再运行安装和启动命令：

```bash
pip install -i https://pypi.tuna.tsinghua.edu.cn/simple waymark-browser
python -m waymark_browser setup
python -m waymark_browser start
```

wheel 内置 App 源码。只有指定 `--ref` 或缺少内置包时，才从 GitHub 下载源码；也可用 `--archive FILE` 指定本地源码包。安装仍需下载 npm 依赖和 Electron 二进制；任一阶段失败或连续 60 秒无进展时，安装程序会提示并切换到 npmmirror 重试该阶段。

或者从源码运行：

```bash
git clone https://github.com/guangxiangdebizi/waymark-browser && cd waymark-browser
npm ci && npm run app
```

**Windows：** 如果智能应用控制拦截了 pip 生成的 `waymark.exe`，请使用安装该包的 Python，依次运行 `python -m waymark_browser setup` 和 `python -m waymark_browser start`。所有子命令都支持这种写法，无需关闭安全策略。若 Electron 下载受阻，可在 PowerShell 中将 `$env:ELECTRON_MIRROR` 设为可信的 Electron 镜像地址，再运行 setup。

**macOS**（Apple 芯片和 Intel 均可）：先装 Node.js 22+，例如 `brew install node`。Homebrew 的 Python 不允许在虚拟环境之外 `pip install`，请用 `pipx install waymark-browser`或装进 venv，然后照上面运行 `waymark setup`、`waymark start`。用 python.org 安装包装的 Python 时，如果 setup 报 `CERTIFICATE_VERIFY_FAILED`，先运行一次 `/Applications/Python 3.x/` 里的 `Install Certificates.command`。App 直接从构建目录运行，还不是打包好的 `.app`，所以程序坞里显示为 “Electron”。快捷键用 Command：⌘T / ⌘W 新建 / 关闭标签页，⌘L 地址栏，⌘R 刷新，⌘[ / ⌘] 后退 / 前进，⌃Tab 切换标签页，⇧⌘B AI 面板，⌘Q 退出；网页里 ⌘C / ⌘V / ⌘A / ⌘Z 正常可用。从程序坞启动的应用（如 Claude Desktop）读不到 shell 的 `PATH`，stdio 配置里请写 `which waymark` 输出的完整路径。Agent 用 `press` 全选时写 `ControlOrMeta+A`（macOS 上是 Command，其他系统是 Control）。

### 接入 AI

```bash
claude mcp add --transport http waymark http://127.0.0.1:9510/mcp      # Claude Code
```

```toml
# Codex：~/.codex/config.toml
[mcp_servers.waymark]
url = "http://127.0.0.1:9510/mcp"
```

只支持 stdio 的客户端：`{"command": "waymark", "args": ["mcp", "--autostart"]}`。

Windows 启动器被拦截时，使用下面的 stdio 配置。如果客户端使用不同的 Python 环境，将 `python` 替换为安装该包的解释器完整路径。

```json
{ "mcpServers": { "waymark": { "command": "python", "args": ["-m", "waymark_browser", "mcp", "--autostart"] } } }
```

### 命令行直接操作

```bash
waymark open https://example.com
waymark snapshot 2
waymark click 2 e1
waymark fill 2 e4=Tom e5=tom@example.com
waymark read 2 --limit 2000     # 长页面：--offset N 读下一段，--grep 词 只看匹配行
waymark audit
waymark pause / waymark resume
waymark --agent codex screenshot 2 --out page.png --max-width 1200   # 应用在别的机器上运行时也能取回
waymark tabs --mine             # 只看自己打开的标签页
waymark read --grep price       # 省略 PAGE：使用本会话上次操作的标签页
waymark download 2 e9 --out .   # 下载链接指向的文件，取回到本机（docs/downloads.md）
waymark auth github.com x.com   # 是否仍处于登录状态：直接问站点，而不是看 cookie 名（docs/auth-status.md）
waymark passwords               # 查看桌面密码本开关（docs/protected-login.zh-CN.md）
waymark sessions --of codex     # 每个 agent 按会话看它做了什么
waymark stats                   # 自动化统计、token 估算、改进建议
```

所有命令都支持 `--json`，并记录是谁执行的（`--agent`，或从 agent 的环境变量自动识别；在终端里手动执行记为 `human`）。PAGE 可以省略：命令会使用本 agent 会话上次操作的标签页；`goto` 在没有可用标签页时会新开一个。

#### Windows 与 PowerShell

- **所有控制台都输出 UTF-8**，页面标题里的 emoji 或私有区字符不会再引发 `UnicodeEncodeError`。如果读取输出的程序按控制台代码页（GBK、cp1252 等）解码，请加 `--ascii` 或设置 `WAYMARK_ASCII=1`：JSON 会用 `\uXXXX` 转义，在任何编码下都能还原。在 Python 里请用 `subprocess.run(..., encoding="utf-8")` 读取。显式设置的 `PYTHONIOENCODING` 会被尊重，无法表示的字符会被转义。
- **不用再写 JSON 引号。** PowerShell 会吞掉 `'{"page": 2}'` 里的内层引号，所以 `waymark call` 也接受 `key=value`（按工具的参数定义转换类型），或者从文件读取：

```powershell
waymark call wait page=2 ms=6000                     # page 和 ms 在参数定义里是数字
waymark call act kind=fill fields.e4=Tom             # 带点的键会嵌套
waymark call read page=2 grep==2026                  # == 强制按文本传
'{"page": 2, "ms": 6000}' | Out-File args.json       # UTF-16 或 UTF-8，有无 BOM 均可
waymark call wait --args-file args.json              # 或写成 '@args.json'（要加引号：PowerShell 里 @name 是 splatting）
waymark type --ref e4 --text-file message.txt        # 长文本、带引号或多行的文本
waymark batch --file steps.json                      # JSON 步骤数组同样可以（scripts --save NAME --file 也行）
waymark eval 3 --file script.js                      # 脚本里带引号；文件可以是 UTF-8 或 UTF-16（--file - 读 stdin）
```

- **更新后有两个 Waymark？** CLI 用 `--url`、`$WAYMARK_URL` 或 9510 端口；MCP 客户端一直用注册时的地址。`waymark doctor --mcp-endpoint http://127.0.0.1:9510/mcp`（地址可用 `claude mcp get waymark` 查看）只读地检查两者是否连到同一个进程，并给出对齐办法；它不会停止任何实例，也不会改注册。
- **退出码说明失败原因**：2 参数错误或缺少标签页，4 用户已暂停，5 标签页已关闭或不存在，6 ref 失效，7 连接中断，1 其他。stderr 上的 `hint:` 行会说明下一步怎么做。

全部命令见 [`cli/README.md`](cli/README.md)。

### 0.9 新增 MCP 工具

| 工具 | 用途 |
|---|---|
| `grep` | 在快照（`ax`，保留 ref）或可见文字（`content`）里查找；支持正则、大小写、上下文和命中上限 |
| `profiles` | `waymark profiles --configure work --proxy direct` 更新指定配置。更换路由会关闭该配置的标签页，其他配置继续运行。[接口和限制](docs/profiles.zh-CN.md#在线更新) |
| `upload` | 用文件控件 ref 或待完成的选择器从服务端[允许目录](docs/security.md)选取文件；空数组清空，总大小默认不超过 2 GiB，可在基础配置或设置文件中用 `uploads.maxBytes` 调整 |
| `diff` | 按标签比较当前与上一次快照，返回新增、删除和变化行；没有基线时返回整份快照 |
| `tab_groups` | 列出组，修改本任务组的名称、颜色、折叠状态，将本任务标签移入或移出组 |
| `save_skill`、`list_skills`、`mark_skill_run` | 把任务步骤保存为 `skills/<name>/SKILL.md`、查看技能和记录使用次数 |
| `read` | 使用 `offset`、`limit` 分段读取；结果给出 `totalLength`，截断时给出 `nextOffset` |
| `pdf` | 在服务端下载目录生成页面 PDF，返回路径和字节数 |
| `windows` | 列出桌面浏览窗口、新建单标签窗口和关闭本任务窗口；Chromium 服务模式返回 `UNSUPPORTED` |
| `history` | 按标题、URL 和时间范围搜索记录的 HTTP(S) 访问；默认仅本任务，允许跨任务时可传 `scope: "all"` |

## 一起构建

Waymark Browser 以 MIT 协议开源，公开开发。三种参与方式：

1. **用：** 跑一遍 `waymark demo`，卡住或不顺手的地方开一个[试跑回报](https://github.com/guangxiangdebizi/waymark-browser/issues/new?template=trial-report.yml)。
2. **插件：** 鼠标轨迹、打字节奏、操作节奏、空闲行为、验证码识别、剪贴板都是插件槽，用 JS 或任意语言接入你自己的模型（[docs/plugins.md](docs/plugins.md)）。
3. **代码：** [路线图](ROADMAP.zh-CN.md)里每一项都有设计说明，[`good first issue`](https://github.com/guangxiangdebizi/waymark-browser/labels/good%20first%20issue) 是拆好的小任务，留言认领即可；见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)。

感谢 @boommelon 和 @kadou111 提的 issue 和修复思路，0.6–0.7 因此成形。

## 合理使用

Waymark 的目标是在你有权自动化的网站上，把人从重复、无意义的操作里解放出来。本地 ddddocr 覆盖文字图片、动态、滑块和按顺序点选这几类常见验证码，输入模型用来让自动化行为更一致，两者都不保证能通过某个网站的风控。请遵守各网站的条款。遇到需要人来处理的验证时，Waymark 会停下来请你接手。`resolved_unverified` 只代表验证环节结束，业务结果仍需确认。

控制接口只监听 `127.0.0.1`，并拒绝跨站和非 JSON 的写请求，其他网页改不了你的设置。

## 状态与路线

已经在日常使用，但仍处早期。已实现：桌面外壳、上述 MCP 工具、可插拔的鼠标、键盘、操作节奏和空闲行为模型、隔离剪贴板、验证处理链、溯源账本、命令行工具和八种语言的界面。下一批插槽：滚动，以及滑块和点选验证插件。计划中：安装包与自动更新、完整无障碍树和 iframe 引用、密码本与 Profile 导入、防篡改账本。

## 开发

```bash
npm ci
npm run build && npm test
npm run app
npm run test:electron              # 在 App 运行时执行端到端测试
npm run test:idle                  # 用无头 Chrome 测空闲行为和页面复原
cd cli && python -m unittest discover -s tests
```

欢迎贡献，见 [CONTRIBUTING.md](CONTRIBUTING.md)。设计文档在 [docs/](docs)。

## 许可证

[MIT](LICENSE)
