# Waymark Browser 在本地存了什么

[English](local-data.md)

这里列出 Waymark 默认保存在本机的文件、保留时间和删除方法。以下路径以 `waymark setup` 安装、`waymark start` 启动为准。`waymark setup --dir DIR` 会把应用和 `data` 目录放在 `DIR`。开启[同步](sync.md)或[通知](notifications.zh-CN.md)前，请先检查接收方和发送的内容。

| 占位符 | 默认值 |
|---|---|
| `~/.waymark` | Windows 上是 `%USERPROFILE%\.waymark`，macOS / Linux 上是 `~/.waymark`。可用 `WAYMARK_HOME` 改位置。 |
| `APP` | `~/.waymark/app`（应用源码和构建产物；`waymark setup --dir` 可改） |

桌面应用的配置在 `APP/config/electron.json`。下文所有 `data/...` 路径都相对于 `APP`。

## 文件清单

| 内容 | 位置 | 里面有什么 | 保留多久 |
|---|---|---|---|
| 操作账本 | `data/electron-audit/events.jsonl` | 每一步一行 JSON：时间；谁操作的（Agent、识别方式、会话、窗口、MCP clientInfo 名称和版本）；标签页；动作；元素 ref；操作前后的页面地址和标题（像凭据的查询参数，如 `token`、`password`、`session`、`code`，值替换为 `***`）；状态、错误和耗时；用了哪个鼠标、键盘、节奏实现；这一步依据的快照 id 和 SHA-256。Agent 输入或填写的内容只记长度。每次工具调用另有一行 `mcp.call`：工具名、不含取值的参数摘要、请求和响应大小、耗时。暂停与恢复、设置变更、Agent 上报的 token 用量也记在账本里。 | 一直保留，直到你删除。`audit.retentionDays`（默认 0 = 不删）在启动时和每天一次删掉更早的行，在「设置 → 存储与同步 → 操作记录」里选天数。 |
| 页面快照 | `data/electron-audit/snapshots/<id>.json` | 页面地址、标题，以及每个可见可交互元素一行：角色、名称（标签文字）和状态。文本框只记 `empty` 或 `filled`，不记内容；下拉框记已选项和选项文字；复选框记勾选与否。文件里的 `hash` 是其 `text` 的 SHA-256，账本里的步骤按 id 和 hash 指向它。 | 随引用它的账本行一起删除（`waymark prune`、`audit.retentionDays`）。 |
| 截图 | `data/electron-audit/screens/<事件 id>.jpg` 或 `.png` | Agent 主动要的截图（`screenshot` 工具、`waymark screenshot`）。桌面应用不会每步自动截图（`APP/config/electron.json` 里 `audit.captureScreenshots` 为 `false`）。 | 启动时和每天一次，删除超过 `audit.screenshotRetentionDays`（默认 14 天）的截图；`waymark prune` 也会删。全部截图最多占 `audit.maxScreenshotBytes`（默认 2 GB，`0` 为不限），先删最旧的。每次删除都在账本里记一条 `audit.retention`，写明是哪个设置删的。 |
| 网络记录 | `data/electron-audit/netlog/` | 网站从浏览器收到了什么、回了什么：每个请求、页面发出的内容、被拒绝时的回复。密码、Cookie、凭据和一次性链接在写入前打码（[network-record.md](network-record.md)）。 | 14 天或 512 MB（`netlog.retentionDays`、`netlog.maxMb`）。`netlog.enabled: false` 关闭。 |
| 浏览器配置目录 | `data/electron-profile/` | Waymark 窗口的 Chromium 配置：cookie、local storage、IndexedDB、缓存、权限、你和 Agent 打开过的标签页历史。登录状态就存在这里。 | 一直保留，直到你删除。 |
| 各 profile 的数据 | `data/electron-profile/profiles/<名字>/`（或这个 profile 的 `userDataDir`） | 设置文件 `profiles` 里声明的每个 profile 各有一份，内容和上面的浏览器配置目录相同（[profiles](profiles.zh-CN.md)），也有自己的 `waymark-session-cookies.enc`。这个 profile 第一次开标签时创建。 | 一直保留，直到你删除；从设置里删掉 profile 不会删它的文件夹。 |
| 会话 cookie 副本 | `data/electron-profile/waymark-session-cookies.enc` | 浏览器会话 cookie（没有过期时间、Chromium 退出时会丢掉的那类）的副本，含名称和值，加密保存（[密钥存储](secret-store.zh-CN.md)），用来让登录在重启后还在。cookie 变化时和退出时写入。 | 启动时只恢复 30 天以内的副本。在“设置 → 保存的登录”里可以关闭，对所有浏览器都有效；也可以在设置文件的 `browser` 下写 `"persistSessionCookies": false`。关闭后，已经留的副本会马上删除。 |
| 独立浏览器自己不留的登录 | profile 文件夹里的 `waymark-engine-cookies.enc` | 用 Chrome、Edge、Chromium、Firefox 或 Camoufox 的 profile，会话 cookie 的加密副本存在这里；一个 profile 用到几种浏览器，就各存一份。Windows 无法加密 Chrome、Edge 和 Chromium 的 cookie、并且你选了 `WAYMARK_KEY_BACKEND=file` 时，从那时起存它们的全部 cookie（[secret-store.zh-CN.md](secret-store.zh-CN.md)）。匿名 profile 从不保留。变化后 10 秒内写入，Waymark 关闭浏览器前再写一次。 | 保留到删除 profile、换成另一台设备或全部退出登录为止。下次启动时放回，过期的 cookie 和超过 30 天的副本不放。 |
| 某个 profile 的记忆 | profile 文件夹里的 `waymark-memory.json` | AI 或你记下的备注、步骤、事实和起始网址（[profiles](profiles.zh-CN.md#关于一个-profile-记住了什么)）。明文保存，机密会被拒绝。 | 直到在控制台或由 AI 忘掉，或删除 profile 的文件夹。 |
| 网站能用这台电脑的什么 | profile 文件夹里的 `waymark-site-permissions.json` | 窗口标签页里的网站要用摄像头、麦克风、位置等时你的回答：哪个网站、什么功能、允许还是不允许、什么时候（[profiles](profiles.zh-CN.md#网站能用这台电脑的什么)）。明文保存。 | 直到在控制台收回，或删除 profile 的文件夹。 |
| 设置 | `data/electron-settings.json`（桌面版若有 `data/settings.json` 会先读它；同名 profile 以桌面文件为准，修改只写入 `data/electron-settings.json`） | 你在控制台里改过的设置（例如界面语言、某个能力插槽用的实现），以及你自己加的内容（下载限制、登录检测配方、首页快捷链接、profile、代理规则）。在控制台改一项只写这一项，所以 Waymark 运行时你手工改的内容会保留；文件读不出来时原样留着，这次修改会被拒绝。写在这里的代理密码和订阅地址在下次启动时加密，文件里只留引用；Waymark 不会把它们写进账本、日志或返回结果。 | 直到你修改或删除。 |
| 保持同步的 profile | `data/sync/`、profile 文件夹里的 `waymark-sync.json`，以及你选的文件夹、共享或存储桶里的 `waymark-sync/` | 只有你开了同步的 profile 才有（[sync](sync.md)）：这台电脑的编号、存放的地方（不含密码）、这台电脑上是哪个版本。正要交给浏览器的 Cookie 在 `waymark-sync-cookies.enc`，加密保存。存放在外面的内容用你的口令加密；口令在 `data/secrets/sync.enc`，加密保存。 | 本机的到你关闭同步为止。外面的到你删除为止：保留最近十个版本，以及三十天内每天一个。 |
| 加密的机密 | `data/secrets/`、`data/network/nodes.enc` | 设置里的代理密码和订阅地址、密钥与加密文件清单、节点池的节点（[密钥存储](secret-store.zh-CN.md)）。密钥本身在操作系统的密钥存储里。 | 直到你删除。`waymark secrets --rotate` 更换密钥。 |
| 公开列表里的节点 | `data/network/public-nodes.json` | [公开列表](proxy.zh-CN.md#谁都能读的公开列表)最近一次读到的节点，列表打不开时启动用。 | 每次刷新重写。 |
| 时区 | `data/zones/<时区>/windowsZones.res` | Windows：告诉账号的浏览器它在哪个时区的一张表（[profiles](profiles.zh-CN.md#身份persona-还是本机)）。里面没有网站和账号的任何内容。 | 没有了会重新生成。 |
| 采集读到的内容 | `data/collected/collected.sqlite`、`data/collected/raw/<网站>/<日期>.jsonl.gz` | [现成的采集](strategies.zh-CN.md)从公开网页读到的内容：看了谁、看了什么、每次读到的数字，以及各网站放行过哪些出口和国家。`raw/` 是网站当时返回的原文。采集不登录，所以里面没有登录信息。 | 读出来的数据一直保留到你删除。原文也一直保留，除非用 `collecting.keepRawDays` 设定几天后删除。 |
| 下载文件 | `data/downloads/<id>/` | Agent 用 `download` 工具下载的文件和网页自己存下的文件（`file/<名称>`）、记录文件 `download.json`（地址、大小、SHA-256、扫描结果），以及配置了扫描器时被标记文件的 `quarantine/`。Waymark 从不打开下载的文件。 | 直到你删除（`waymark downloads delete ID`）。设置文件里的 `downloads.directory` 可改目录。 |
| 应用日志 | `~/.waymark/logs/app.log` | `waymark start` 启动的应用的控制台输出：启动信息、警告和错误。 | 到 10 MB 时移到 `app.log.1`，更早的依次移到 `.2`、`.3`；启动时和运行中都会检查。移动的那一瞬间写入的行可能丢失。 |
| 单次运行 | `~/.waymark/runs/<任务>/` 和 `~/.waymark/logs/run.log` | 每次 `waymark run` 一份回执：任务、时间、结果、数量、对应的运行记录 ID、剩余进程和 `--then` 命令。`last-check.json` 是最近一次「没有可做的」。日志是所启动的 Waymark 的控制台输出。 | 每个任务保留最近 50 份；日志超过 5 MB 时重新开始。 |
| 按名字保存的提取 | `data/site-packs/own.<host>/` | agent 用 `read {as}` 保存的选择器（[说明](extract.md#saved-by-name)），不含读到的值；旁边留有以前的版本。 | 直到你删除该文件夹。 |
| 定时任务 | `data/tasks/schedules-<实例>.sqlite` 和旁边的 `schedules-<实例>-files/<计划>/<运行>/` | 计划、每次运行的记录和返回内容、各站点的访问。网页只保存标题和正文开头约 280 个字符。文件夹里是工作流模块写的文件和超过 256 KB 的结果（[定时任务](scheduled-workflows.zh-CN.md)）；设了 `schedules.resultRetentionDays` 时，超过天数的会删，每个计划最近一次的除外。升级不动这个文件夹，也不先复制它；备份两者都包含。 | 直到你彻底删除计划；移到回收站时全部保留。`schedules.runDays`（默认 0 = 不删）每天删一次更早的运行记录连同文件，每个计划最近 50 次、最近一次成功和你审过的都留着。文件占的空间在下次启动时还给磁盘。 |
| 系统条目 | `~/.waymark/os-schedules.json` | `waymark schedules install` 在任务计划程序、launchd 或 systemd 里建的条目：计划 ID、名称、分钟和命令。 | 到 `waymark schedules uninstall` 为止。 |
| 访问令牌 | `data/tasks/access-<实例>.sqlite` | 第一次执行 `waymark tokens create` 时创建：每个令牌的名称、权限、配置文件、时间和 SHA-256，不存令牌本身（[access](access.md)）。 | 直到你删除；删除后所有令牌失效。 |
| 主令牌 | `~/.waymark/access/<端口>.token` | 第一次要求令牌时创建，供命令行和窗口使用，只有当前用户可读。 | 直到你删除；下次启动会重新生成。 |
| 重启后启动 | `~/.waymark/service.json`；浏览器 profile 文件夹里的 `waymark-alive.json` | 前者只在执行 `waymark service install` 后才有：登录后要启动哪些实例、什么时候启动过、结果如何。后者一直有：这个实例最后一次在运行的时间，每分钟写一次（[重启之后](service.zh-CN.md)）。 | 前者保留到 `waymark service remove`；后者不断覆盖。 |
| 进程文件 | `~/.waymark/app.json` | `waymark start` 启动的进程号、应用目录和地址，供 `waymark stop` 使用。 | `waymark stop` 时删除。 |
| 原地升级的实例 | `~/.waymark/instances/<端口>/` | 由 `scripts/upgrade_windows.py` 创建。原来把数据放在版本目录里的实例，上面各行的 `data/...` 搬到这里的 `data/`；`backups/` 是每次升级前的一份副本（不含缓存，含登录状态）；`config.json`、`launch.cmd`、`startup.log` 用于启动；`rehearsal.log` 是某个版本试启动失败时写下的内容；`switching.lock` 是空文件，升级关闭实例期间由升级程序占用。 | 手动删除前一直保留。 |
| 更新期间不关的浏览器 | 浏览器配置目录里的 `waymark-handover.json`，每个浏览器自己目录里的 `waymark-browser-handover.json` | 只在两个版本交接的几秒里存在：哪些标签页、任务和 MCP 会话要接着用，桌面窗口里标签页的顺序，以及一次性口令。只有你自己能读，读过就删，不进任何备份。里面没有 Cookie，也没有代理地址 |
| 升级记录与留底 | `data/electron-profile/waymark-state.json`、`data/state-backups/` | 数据上次由哪个版本使用、各文件是什么格式；每次升级前的留底（[升级时怎么处理](#升级时怎么处理)）。 | 保留最近五份留底。 |
| 助手对话 | `data/assistant/` | 你和助手说的话，以及每次工具调用一个文件（传入和返回的内容，密钥已去掉）。 | 直到你删除；删除后 30 天内可还原。`assistant.keepDays`（默认 0 = 不删）会删掉这么多天没有新消息的对话，等你回答的除外。 |
| 清理设置 | `~/.waymark/tidy.json` | Windows：打开自动清理后，每次更新留几个旧版本、几份备份，以及上次清理的时间（[更新会留下什么](rollout-routing.md#what-updates-leave-behind)）。 | 直到你删除，删除即关闭自动清理。 |
| 实例的名字 | `~/.waymark/instance-names.json` | 你给这台电脑上各个 Waymark 起的名字，按端口记（[同一台电脑上的几个实例](service.zh-CN.md#同一台电脑上的几个实例)）。 | 直到你去掉名字。 |
| 窗口 | `~/.waymark/window.json`；浏览器 profile 文件夹里的 `waymark-window.json` | Windows：这台电脑上各个 Waymark 共用的窗口上次在什么位置（[共用一个窗口](service.zh-CN.md#同一台电脑上的几个实例)）。后者只在升级时窗口正显示着的那几秒里存在。 | 前者会被覆盖；后者读完就删。 |
| 安装记录 | `~/.waymark/install.json` | 最近一次 `waymark setup` 装到的应用目录（0.7.6 起），让 `start`、`doctor` 不加 `--app-dir` 也能找到 `setup --dir` 选的目录。 | 下次 `waymark setup` 时覆盖。 |
| 安装来源 | `APP/.waymark-source.json` | `waymark setup` 的代码来源：GitHub release / ref 或本地源码包、其 SHA-256 以及是否通过校验。 | 下次 `waymark setup` 时覆盖。 |

**管理中心**（Ctrl+Shift+M，macOS 上是 Shift+Command+M）和**数据面板**（Ctrl+Shift+D）不单独存数据，每次打开都从账本读取。Insights 的指标、会话汇总和建议由账本计算，没有独立的报告数据库。你主动导出或保存的文件留在自己选的目录，直到你删除。

**本地验证码识别。** ddddocr 识别验证码时，图片通过管道交给本机的 Python 进程（`python/ocr_worker.py`）。Waymark 不把验证码图片写到磁盘；账本记录发现了验证、怎么处理的，不记答案。

**剪贴板。** 默认剪贴板是 Waymark 内部按会话隔离的剪贴板，不读写系统剪贴板，除非你把剪贴板插槽切换成系统剪贴板。

## 升级时怎么处理

上面每一样东西都登记在 `src/core/state/registry.ts`：放在哪、格式是第几版、丢了要不要紧。浏览器配置目录里的 `waymark-state.json` 记着这份数据上次由哪个版本使用、各是什么格式。

换版本后的第一次启动，在读取任何数据之前：

1. 数据格式比当前版本认识的更新时，拒绝启动，不写任何内容。
2. 把丢不得的东西复制到 `data/state-backups/<时间>-<旧版本>/`：设置、密钥、账号和指纹身份、Cookie、代理和出口、定时任务、令牌、技能、脚本、各 profile 的记忆、保存的密码、打开的标签页。保留最近五份。历史（账本、截图、任务、下载）和 Cookie 以外的浏览器存储不在里面，`scripts/upgrade_windows.py` 会另外备份。
3. 把旧格式的文件换成新格式，再全部清点一遍。哪一步失败或少了东西，就把留底放回去，并带着原因停止启动。

`scripts/upgrade_windows.py` 在实例停下后清点一次，再和新版本启动时看到的比对（Cookie 按账号比），少了任何一样就退回旧版本。比的是数量，不比内容；读不出来的数量不参与比较。更新期间一直开着的浏览器（[说明](rollout-routing.md#browsers-that-stay-open)）自己在写 Cookie，所以这部分既不清点也不复制。

`GET /api/state`、MCP 工具 `instance` 和**设置 → 存储与同步**都能看到存了什么、有多少、升级过几次。数据多时统计要花些时间，所以先给出上一次统计的数字，`countedAt` 是它的时间，谁也不用等；`counting` 为 true 表示正在重新统计，再问一次就是新的。`GET /api/storage`（占用空间）也是这样，刚启动时还没有数字。留底里有登录状态，要像配置目录一样保管；AI 不能从里面上传文件。

新增一种文件时要先登记，源码里出现没登记的文件名，`tests/state_upgrade.test.ts` 会失败。旧版本会读错新格式时，把 `format` 加一，并在 `steps` 里写上转换步骤。

## 目录“已被占用”

Waymark 使用数据目录期间，目录里有一个 `waymark-userdata.lock`。崩溃或被强制结束后文件会留下；下次启动时，如果原进程已经不在，或者现在占用这个进程号的程序是在写锁之后才启动的，就自动清除。如果启动被拒绝，错误信息会写明占用目录的程序和它的启动时间：用 `waymark stop` 或关闭它的窗口来结束；自己启动起来的，用窗口菜单里的「退出 Waymark」。

一个数据目录只运行一个桌面版 Waymark。再打开一次会把它的窗口叫到前面，最小化了也一样，第二次启动随即以代码 0 结束。数据目录不同的实例可以同时运行。如果前一个还在关闭，第二个会等数据空出来再启动，最多等 60 秒（`WAYMARK_START_WAIT_SECONDS`）。自己启动起来的 Waymark 平时没有窗口，关掉叫出来的窗口也不会结束它（[没有窗口地运行](service.zh-CN.md#没有窗口地运行)）。

`waymark stop` 先请应用自己关闭，最多等 20 秒，仍未退出才强制结束。

## 桌面版启动不了时

缺文件、端口被别的程序占用、数据目录正在被使用：从图标启动会用系统语言弹出说明，下面附技术信息，然后结束。有人读取输出的启动（`waymark start`、`waymark run`、升级、计划任务）不弹窗：日志里有一行 `Waymark cannot start: ...`，退出代码是 1。两种情况都不会留下进程。

## 怎么删

先停掉应用（`waymark stop`、「退出 Waymark」，手动启动的也可以直接关闭窗口），然后：

| 要删的内容 | 做法 |
|---|---|
| N 天前的账本行、快照和截图 | `waymark prune --days N` 先列出会删什么；`waymark prune --days N --yes` 真删。账本经临时文件重写。 |
| N 天前的全部历史：操作记录、截图、任务、定时任务的运行记录、助手对话 | 「设置 → 存储与同步 → 立即清理」，先列出有哪些、有多大，由你勾选；或 `waymark tidy --days N`，确认后加 `--yes`。 |
| 旧版本和更新留下的备份 | 同一页，或 `waymark tidy`，确认后 `waymark tidy --yes`。 |
| 全部溯源记录 | 删除 `data/electron-audit/`，下次启动会新建空的。 |
| 登录状态和浏览数据 | 删除 `data/electron-profile/`（含 `waymark-session-cookies.enc`）。 |
| 只删会话 cookie 副本 | 删除 `data/electron-profile/waymark-session-cookies.enc`。 |
| 某个 profile 的登录和数据 | 在 Waymark 停止时删除 `data/electron-profile/profiles/<名字>/`（或它的 `userDataDir`）。 |
| 下载文件 | 控制台“运行记录 → 下载”，`waymark downloads delete ID`，或删除 `data/downloads/`。 |
| 设置 | 删除 `data/electron-settings.json`，下次启动恢复默认。 |
| Waymark 存的全部内容 | 删除 `~/.waymark` 和 `APP`（没用 `setup --dir` 另选目录时 `APP` 就在 `~/.waymark` 里），再 `pip uninstall waymark-browser`（或 `pipx uninstall waymark-browser`）。 |

**从干净的账本开始演示。** 账本在应用目录里，即 `APP/data/electron-audit/`（Windows 上是 `<应用目录>\data\electron-audit\`），不在 `WAYMARK_HOME` 里：换一个新的 `WAYMARK_HOME` 不会清空它，活动面板和管理中心里仍会有旧的「关闭标签页」等步骤。想只显示下一次的步骤：`waymark stop`，把这个目录移走或删掉，再 `waymark start`，Waymark 会新建一个空账本。想保留界面语言，就别动 `data/electron-settings.json`。

```powershell
waymark stop
Move-Item "$env:USERPROFILE\.waymark\app\data\electron-audit" "$env:USERPROFILE\waymark-ledger-backup"
waymark start
```

**升级前先停掉 Waymark。** 把数据、自定义配置和插件备份到安装目录以外。`waymark setup` 只保留 `data/`、`node_modules/` 和 `.venv/`。它会替换 `APP` 内的其他文件，包括 `config/local.json` 和 `config/electron.json`。原先指定过目录时，请再次使用相同的 `--dir DIR`。启动前恢复本地设置，包括你调整过的 `audit.retentionDays`。

## 页面内容会去哪：模型服务的数据边界

Waymark Browser 只在一种情况下调用语言模型：你在控制台里给[助手](assistant.zh-CN.md)接上了一个。这时，你发的消息、附上的选中内容，以及助手用工具拿到的结果（可能包含页面文字），会发给你选的模型服务；密钥加密保存在这台电脑上。没有接模型时，Waymark 没有模型 API key，也不向模型服务发送任何内容。

你的 Agent 用的是它自己的模型。Claude Code、Codex 或其他 MCP 客户端调用 Waymark 的工具并拿到结果：`read` 返回的页面文字、`snapshot` 返回的元素名称和字段内容、截图、下载的文件内容、`act` 的结果。Agent 随后把拿到的内容发给它所配置的模型服务，适用该服务的条款。工具返回给 Agent 的任何内容，都可能到达那个模型服务。

把这条边界收窄的做法：

- 输入敏感信息前先点**暂停全部 AI**。恢复前请检查页面上的内容和[保存的登录](protected-login.zh-CN.md)。默认设置允许 Agent 重用已保存的登录。需要时可改为每次询问。
- 密码、银行卡号、一次性验证码字段，对 Agent 只显示 `filled (value hidden)`。
- 关闭无关页面。用[访问令牌](access.md)限制客户端能读取的档案及允许它执行的操作。
- 像对待任何你会粘贴给 Agent 的内容一样，为 Agent 选择模型服务及其数据设置和保留策略。

Demo（`waymark demo`）用的是 `127.0.0.1` 上的假数据页面，脚本 Agent 是本地脚本，不调用任何模型。如果让你自己的 Agent 去填这张 Demo 工单，这些假数据会像其他页面内容一样发给你 Agent 的模型服务。

## 查询新版本

有人打开控制台、而上次的回答已经过了一天时，Waymark 会通过系统代理去 `https://api.github.com/repos/guangxiangdebizi/waymark-browser/releases/latest` 问最新发布的是哪个版本。请求里没有版本号、电脑信息和账号；和打开任何网页一样，GitHub 看得到来源的网络地址。回答只放在内存里。它不下载任何东西：主页显示一行并给出链接，**设置 → 帮助** 里写着查到了什么。

- 在那里关掉（**有新版本时告诉我**），或在设置文件里写 `"updates": { "check": false }`，或运行 `waymark update disable`。关掉以后不再询问，除非你点**现在看看**。
- `"updates": { "feed": "https://…" }` 可以换成别的地址，它要像 GitHub 那样回答 `tag_name` 和 `html_url`。
- 从源码运行时默认不问。没有人打开控制台的 Waymark 也不会问。

这里不安装任何东西。会安装的是[自动更新](rollout-routing.md#automatic-updates-between-jobs-windows)，它有自己的开关，也会自己核对发布来源。

## 浏览器缓存

每个 profile 的每种缓存（网页、编译后的脚本）最多占 `browser.hygiene.diskCacheBytes`，默认 100 MB，对桌面应用和 Chrome、Edge、Chromium、Firefox、Camoufox 都有效。设为 `0` 则由浏览器自己决定，它会按磁盘剩余空间来定。改动在浏览器下次启动时生效。

- 浏览器运行时，缓存里还有未合并的改动，会比上限大（Chrome 145 实测最多约多 200 MB），关闭时合并。
- 有些浏览器并不对每种缓存都遵守上限，有上限之前就已经很大的缓存也不会马上变小。所以浏览器关闭时，Waymark 会清空超过上限两倍的缓存；桌面应用每小时检查一次自己的脚本缓存。
- `browser.hygiene.trimCacheOnPark: true` 会在每次停放 profile 时清空缓存。下次使用要全部重新从网络加载，所以默认关闭。

Cookie、登录状态、网站数据，以及网站为离线使用保存的内容都不在此列。哪些算缓存由 `src/core/state/profileCaches.json` 一处列出，升级时的留底也用这一份。

## 局限

- 不 prune 也不设 `audit.retentionDays` 时，`events.jsonl` 没有大小上限。用 Windows 托管安装脚本启动的实例，它的 `startup.log` 也没有。
- 写在 `APP/config/electron.json` 里的设置会被 `waymark setup` 更新时覆盖。控制台把 `audit.retentionDays` 写进设置文件，不会被覆盖。
- 以你的身份运行的程序可以打开加密文件（[密钥存储](secret-store.zh-CN.md#局限)）。
- 人在页面里的输入和点击不写入账本；暂停与恢复、设置变更、验证接管会写入。
