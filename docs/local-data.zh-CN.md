# Waymark Browser 在本地存了什么

[English](local-data.md)

Waymark Browser 记录的所有内容都以文件形式存在你自己的机器上。本页逐个列出文件：存了什么、在哪、保留多久、怎么删。路径以 `waymark setup` 安装、`waymark start` 启动为准；`waymark setup --dir DIR` 会把应用（连同它的 `data` 目录）放到 `DIR`。

| 占位符 | 默认值 |
|---|---|
| `~/.waymark` | Windows 上是 `%USERPROFILE%\.waymark`，macOS / Linux 上是 `~/.waymark`。可用 `WAYMARK_HOME` 改位置。 |
| `APP` | `~/.waymark/app`（应用源码和构建产物；`waymark setup --dir` 可改） |

桌面应用的配置在 `APP/config/electron.json`。下文所有 `data/...` 路径都相对于 `APP`。

## 文件清单

| 内容 | 位置 | 里面有什么 | 保留多久 |
|---|---|---|---|
| 操作账本 | `data/electron-audit/events.jsonl` | 每一步一行 JSON：时间；谁操作的（Agent、识别方式、会话、窗口、MCP clientInfo 名称和版本）；标签页；动作；元素 ref；操作前后的页面地址和标题（像凭据的查询参数，如 `token`、`password`、`session`、`code`，值替换为 `***`）；状态、错误和耗时；用了哪个鼠标、键盘、节奏实现；这一步依据的快照 id 和 SHA-256。Agent 输入或填写的内容只记长度。每次工具调用另有一行 `mcp.call`：工具名、不含取值的参数摘要、请求和响应大小、耗时。暂停与恢复、设置变更、Agent 上报的 token 用量也记在账本里。 | 一直保留，直到你删除。`APP/config/electron.json` 里的 `audit.retentionDays`（默认 0 = 不删）会在启动时删掉更早的行。 |
| 页面快照 | `data/electron-audit/snapshots/<id>.json` | 页面地址、标题，以及每个可见可交互元素一行：角色、名称（标签文字）和状态。文本框只记 `empty` 或 `filled`，不记内容；下拉框记已选项和选项文字；复选框记勾选与否。文件里的 `hash` 是其 `text` 的 SHA-256，账本里的步骤按 id 和 hash 指向它。 | 随引用它的账本行一起删除（`waymark prune`、`audit.retentionDays`）。 |
| 截图 | `data/electron-audit/screens/<事件 id>.jpg` 或 `.png` | Agent 主动要的截图（`screenshot` 工具、`waymark screenshot`）。桌面应用不会每步自动截图（`APP/config/electron.json` 里 `audit.captureScreenshots` 为 `false`）。 | 启动时删除超过 `audit.screenshotRetentionDays`（默认 14 天）的截图；`waymark prune` 也会删。 |
| 浏览器配置目录 | `data/electron-profile/` | Waymark 窗口的 Chromium 配置：cookie、local storage、IndexedDB、缓存、权限、你和 Agent 打开过的标签页历史。登录状态就存在这里。 | 一直保留，直到你删除。 |
| 各 profile 的数据 | `data/electron-profile/profiles/<名字>/`（或这个 profile 的 `userDataDir`） | 设置文件 `profiles` 里声明的每个 profile 各有一份，内容和上面的浏览器配置目录相同（[profiles](profiles.zh-CN.md)），也有自己的 `waymark-session-cookies.json`。这个 profile 第一次开标签时创建。 | 一直保留，直到你删除；从设置里删掉 profile 不会删它的文件夹。 |
| 会话 cookie 副本 | `data/electron-profile/waymark-session-cookies.json` | 浏览器会话 cookie（没有过期时间、Chromium 退出时会丢掉的那类）的副本，含名称和值，用来让登录在重启后还在。cookie 变化时和退出时写入。 | 启动时只恢复 30 天以内的副本。在 `APP/config/electron.json` 的 `browser` 下设 `"persistSessionCookies": false` 可关闭。 |
| 设置 | `data/electron-settings.json`（桌面版若有 `data/settings.json` 会先读它；同名 profile 以桌面文件为准，修改只写入 `data/electron-settings.json`） | 界面语言、各能力插槽当前用的实现、鼠标游走开关，以及你自己加的内容（下载限制、登录检测配方、首页快捷链接、profile、代理规则）。写在这里的代理密码是明文；Waymark 不会把它写进账本、日志或返回结果。 | 直到你修改或删除。 |
| 下载文件 | `data/downloads/<id>/` | Agent 用 `download` 工具下载的文件（`file/<名称>`）、记录文件 `download.json`（地址、大小、SHA-256、扫描结果），以及配置了扫描器时被标记文件的 `quarantine/`。Waymark 从不打开下载的文件。 | 直到你删除（`waymark downloads delete ID`）。设置文件里的 `downloads.directory` 可改目录。 |
| 应用日志 | `~/.waymark/logs/app.log` | `waymark start` 启动的应用的控制台输出：启动信息、警告和错误。 | 每次启动追加，不轮转。 |
| 进程文件 | `~/.waymark/app.json` | `waymark start` 启动的进程号、应用目录和地址，供 `waymark stop` 使用。 | `waymark stop` 时删除。 |
| 安装记录 | `~/.waymark/install.json` | 最近一次 `waymark setup` 装到的应用目录（0.7.6 起），让 `start`、`doctor` 不加 `--app-dir` 也能找到 `setup --dir` 选的目录。 | 下次 `waymark setup` 时覆盖。 |
| 安装来源 | `APP/.waymark-source.json` | `waymark setup` 的代码来源：GitHub ref 或本地源码包，及其 SHA-256。 | 下次 `waymark setup` 时覆盖。 |

**管理中心**（Ctrl+Shift+M，macOS 上是 Shift+Command+M）和**数据面板**（Ctrl+Shift+D）不单独存数据，每次打开都从账本读取。Insights 的指标、会话汇总和建议由账本计算，没有独立的报告数据库。你主动导出或保存的文件留在自己选的目录，直到你删除。

**本地验证码识别。** ddddocr 识别验证码时，图片通过管道交给本机的 Python 进程（`python/ocr_worker.py`）。Waymark 不把验证码图片写到磁盘；账本记录发现了验证、怎么处理的，不记答案。

**剪贴板。** 默认剪贴板是 Waymark 内部按会话隔离的剪贴板，不读写系统剪贴板，除非你把剪贴板插槽切换成系统剪贴板。

## 怎么删

先停掉应用（`waymark stop`，或关闭窗口），然后：

| 要删的内容 | 做法 |
|---|---|
| N 天前的账本行、快照和截图 | `waymark prune --days N` 先列出会删什么；`waymark prune --days N --yes` 真删。账本经临时文件重写。 |
| 全部溯源记录 | 删除 `data/electron-audit/`，下次启动会新建空的。 |
| 登录状态和浏览数据 | 删除 `data/electron-profile/`（含 `waymark-session-cookies.json`）。 |
| 只删会话 cookie 副本 | 删除 `data/electron-profile/waymark-session-cookies.json`。 |
| 某个 profile 的登录和数据 | 在 Waymark 停止时删除 `data/electron-profile/profiles/<名字>/`（或它的 `userDataDir`）。 |
| 下载文件 | `waymark downloads delete ID`，或删除 `data/downloads/`。 |
| 设置 | 删除 `data/electron-settings.json`，下次启动恢复默认。 |
| Waymark 存的全部内容 | 删除 `~/.waymark` 和 `APP`（没用 `setup --dir` 另选目录时 `APP` 就在 `~/.waymark` 里），再 `pip uninstall waymark-browser`（或 `pipx uninstall waymark-browser`）。 |

**从干净的账本开始演示。** 账本在应用目录里，即 `APP/data/electron-audit/`（Windows 上是 `<应用目录>\data\electron-audit\`），不在 `WAYMARK_HOME` 里：换一个新的 `WAYMARK_HOME` 不会清空它，活动面板和管理中心里仍会有旧的「关闭标签页」等步骤。想只显示下一次的步骤：`waymark stop`，把这个目录移走或删掉，再 `waymark start`，Waymark 会新建一个空账本。想保留界面语言，就别动 `data/electron-settings.json`。

```powershell
waymark stop
Move-Item "$env:USERPROFILE\.waymark\app\data\electron-audit" "$env:USERPROFILE\waymark-ledger-backup"
waymark start
```

`waymark setup` 更新应用时保留 `data/`、`node_modules/` 和 `.venv/`，`APP` 里的其他内容（包括 `config/electron.json`）都会替换。改过的 `audit.retentionDays` 或 `persistSessionCookies` 在更新后需要重新设置。

## 页面内容会去哪：模型服务的数据边界

Waymark Browser 本身不调用任何语言模型，没有模型 API key，也不向模型服务发送任何内容。

调用模型的是你的 Agent。Claude Code、Codex 或其他 MCP 客户端调用 Waymark 的工具并拿到结果：`read` 返回的页面文字、`snapshot` 返回的元素名称和字段内容、截图、下载的文件内容、`act` 的结果。Agent 随后把拿到的内容发给它所配置的模型服务，适用该服务的条款。工具返回给 Agent 的任何内容，都可能到达那个模型服务。

把这条边界收窄的做法：

- 登录、输入密码等敏感信息、过验证，都由你自己来：按「暂停 AI」（右侧 AI 面板 →「活动」页的控制卡；点顶部的 AI 状态胶囊可打开面板），操作完再点「恢复 AI」。暂停期间 Agent 的所有读写都会被拒绝，页面内容不会到 Agent 手里。
- 密码、银行卡号、一次性验证码字段，对 Agent 只显示 `filled (value hidden)`。
- 让 Agent 只在需要的标签页里工作，其他标签页关掉：Agent 能列出并读取任何打开的标签页。
- 像对待任何你会粘贴给 Agent 的内容一样，为 Agent 选择模型服务及其数据设置和保留策略。

Demo（`waymark demo`）用的是 `127.0.0.1` 上的假数据页面，脚本 Agent 是本地脚本，不调用任何模型。如果让你自己的 Agent 去填这张 Demo 工单，这些假数据会像其他页面内容一样发给你 Agent 的模型服务。

## 局限

- 不 prune 也不设 `audit.retentionDays` 时，`events.jsonl` 和 `app.log` 没有大小上限。
- `audit.retentionDays` 和 `persistSessionCookies` 写在 `APP/config/electron.json` 里，`waymark setup` 更新时会覆盖。
- `waymark-session-cookies.json` 以明文 JSON 保存 cookie 值，只受操作系统用户账户的文件权限保护。
- 人在页面里的输入和点击不写入账本；暂停与恢复、设置变更、验证接管会写入。
