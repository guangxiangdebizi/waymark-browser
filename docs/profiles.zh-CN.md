# 多账号 Profile：几个账号同时在线

[English](profiles.md)

用 `waymark profiles --create reader --anonymous` 创建不保留登录的访客档案。MCP `profiles`
的 create 和 POST /api/profiles 接受 `anonymous: true`。已有公开列表时，
`waymark call network action=assign profile=reader node=public` 也会为新名称创建访客档案。
已有账号不会被转成访客，也不会复用旧数据目录。

一个 profile 就是一份独立的浏览器存储：cookie、localStorage、IndexedDB、缓存，以及 Waymark 自己保存的会话 cookie 副本。每个标签页从打开到关闭都属于同一个 profile。同一个网站开在两个 profile 的标签里，就是两份互不相干的登录，可以同时在线：在一个标签里登录 B 账号，不会把另一个标签里的 A 账号顶掉；切换账号也不用再退出、重新登录。

`default` 仍使用 `browser.userDataDir`。升级时保留这个目录，浏览器就能继续使用其中的 cookie。共享访问权限前，请了解 [Waymark 在本地保存的内容](local-data.zh-CN.md)。

## 关于一个 profile 记住了什么

AI 或你可以记下下一个 AI 不必重新摸索的事：打开哪个工作台、什么不能动、哪套步骤行得通。MCP 里用 `profiles`：`{"action": "remember", "profile": "work", "memory": {"facts": {"工作台": "Acme 欧洲区"}}}` 写入，`{"action": "memory"}` 读取，`{"action": "forget"}` 全部忘掉；控制台在 **账号与代理 → ⋯ → 记忆**。

- 有 `notes`、`sopPlaybook`、最多 25 条 `facts` 和 `lastUrl`。同时写不同的事实，都会保留；替换 `notes` 或 `sopPlaybook` 要带上读到的 `expectedRevision`，否则返回 `CONFLICT` 和现在的内容，什么都不写。
- 密码、密钥、Cookie、卡号、验证码会被拒绝，单独出现的六位数字也会。股票代码之类请写成 `SH600519`。
- 明文存在这个 profile 的文件夹里，别的 profile 看不到；不会自动塞给 AI，profile 列表里只说明有几条。

## 声明 profile

写在设置文件里（桌面版是 `APP/data/electron-settings.json`，其他情况是 `settingsFile` 指向的文件）：

```json
{
  "profiles": {
    "xhs-a": { "label": "小红书 A" },
    "xhs-b": { "label": "小红书 B", "color": "#2f9e44", "proxy": "http://127.0.0.1:7891" }
  }
}
```

| 键 | 含义 |
|---|---|
| 名字（键名） | 1–32 个小写字母、数字、`-` 或 `_`。`default` 已被占用。 |
| `label` | 显示在这个 profile 的标签上，不写就用名字。 |
| `color` | 标签上标记的颜色（`#rgb` 或 `#rrggbb`），不写会自动挑一个。 |
| `userDataDir` | 数据放在哪，不写是 `APP/data/electron-profile/profiles/<名字>`。 |
| `proxy` | 这个 profile 的所有地址都走这个代理：`direct`、`http://host:port`、`https://host:port`、`socks5://host:port`、`socks4://host:port`；要用户名的代理写 `http://用户名:密码@host:port`。见 [proxy.zh-CN.md](proxy.zh-CN.md)。 |
| `directHosts` | 不走这个 profile 的代理的网站，它们会看到这台电脑的真实 IP：`["git.example.com", "*.corp.example.com", "10.0.0.0/8"]`。见 [proxy.zh-CN.md](proxy.zh-CN.md#不走代理的网站)。 |
| `device` | Persona 呈现的设备（显卡、屏幕、核数、内存），以及什么时候换。见[自己选设备](#自己选设备以及什么时候换)。 |
| `persona` | `auto`（默认）、`on` 或 `off`：网站看到的是这个 profile 自己的设备（它的 Persona），还是本机。见[身份](#身份persona-还是本机)。 |
| `geo` | `auto`（默认）、`host`、`domestic`、`international`，或任一 ISO 3166-1 alpha-2 国家代码（`US`、`JP`、`RU`、`BR` 等；`ZZ`、`XK` 会被拒绝）：Persona 的时区和语言。 |
| `languages` | `navigator.languages` 和 `Accept-Language`，按优先顺序写，如 `["zh-CN", "zh", "ja-JP"]`；第一项同时是 locale。时区仍跟随 `geo`。不写时用 `geo` 所在地的语言。 |

配置[托管订阅](proxy.zh-CN.md#代理池)后，`pool:auto` 由 Waymark 分配并保留节点；`pool:<节点名>` 选择指定节点。

`browser.persona` 和 `browser.geo` 是 `default` 的同名设置；具名 profile 没写这两项时也用它们。

手动修改设置文件后要重启 Waymark。配置写错（名字不合法、代理地址解析不了）时，Waymark 会在启动时停下，报出是哪一项设置有问题；不会带着错误配置启动，把流量发错地方。

## 在线更新

`waymark profiles --configure work --proxy direct --geo CN` 新建或更新名为 `work` 的配置。也可以调用 MCP 工具 `profiles`，参数为 `{"action":"configure","profile":"work","proxy":"direct","geo":"CN"}`，或向 `PATCH /api/profiles/work` 提交 `{"proxy":"direct","geo":"CN"}`。变更会写入设置文件。还可以修改 `label`、`color` 和 `typing` 速度档位。

**读哪个文件、写哪个文件。** 桌面版使用默认 `settingsFile` 时，启动会读两个文件：先读 `data/settings.json`（兜底文件，兼容旧安装），再读 `data/electron-settings.json`。`profiles` 按名字合并：第二个文件里有的名字整条替换第一个文件里的同名配置，只在第一个文件里的名字照常可用。修改只写入配置的 `settingsFile`（`data/electron-settings.json`，第一次修改时创建），从不写兜底文件；所以桌面文件也有某个名字时，只改兜底文件里的这条不会生效。自定义 `settingsFile` 和 Chromium 服务器模式只读写那一个文件。`waymark profiles` 末尾列出 `--configure` 写入的文件、按顺序读到的文件和被覆盖的名字（MCP `profiles` 的 `settings.writeTarget`、`settings.layers`、`settings.shadowed`；只有名字和路径，不含设置值），`--configure` 的返回里也有 `settingsFile`。

`--engine`、`--persona`、`--languages`（`zh-CN,zh,ja-JP`）用法相同；空值（`--persona ""`）恢复为共用设置。走托管代理池的 profile 除了代理池线路本身，其他设置都可以不重启修改。

**运行中直接编辑文件。** `profiles` 下的改动会在每次列表、每次打开标签页和每次 `--configure` 之前重新读取，不需要重启。有标签页打开的 profile 保持原样：`profiles` 显示 `settingsPending`（改了什么，以及对应的时区和 locale），标签页关闭后生效。托管代理池线路和 `userDataDir` 需要重启，`profiles` 以外的设置也需要重启。文件读不出来或有错误时不改变任何设置，`settings.reloadError` 会指出错误。

切换代理或地区前，先保存工作，结束活动任务，关闭人工控制的标签页。切换会关闭该配置的运行中标签页并释放对应引擎，不影响其他配置。参数校验失败不会关页；后续写盘失败时，已关闭的页面不会自动重开。代理凭据、代理池、分片、默认配置和引擎选择仍需修改文件并重启。

重启后，系统保留已保存的代理任务标签 ID，首次使用时按当前规则选择引擎。磁盘记录和实际浏览器相差超过一个主版本时，可在健康报告 JSON 中查看 `identity.versionJump`。这个诊断只说明版本差异，不能预测网站是否要求重新登录。

## 怎么用

| | MCP | CLI |
|---|---|---|
| 列出 profile、各自开着的标签、各自怎么上网 | `profiles` | `waymark profiles` |
| 在某个 profile 里开标签 | `tabs {"action": "new", "url": ..., "profile": "xhs-a"}` | `waymark open URL --profile xhs-a` |
| 以某个 profile 打开地址 | `navigate {"url": ..., "profile": "xhs-a"}` | `waymark goto URL --profile xhs-a` |
| 只看一个 profile 的标签 | `tabs {"action": "list", "profile": "xhs-a"}` | `waymark tabs --profile xhs-a` |
| 某个 profile 的 cookie | `cookies {"action": "export", "profile": "xhs-a"}` | `waymark cookies export --profile xhs-a` |
| 某个 profile 的登录状态 | `auth_status {"profile": "xhs-a"}` | `waymark auth --profile xhs-a` |

- `navigate` 带 `profile` 时，如果当前会话的标签就在这个 profile 里，就用这个标签；否则在这个 profile 里新开一个标签，结果的 `note` 会说明。用 `page` 指定的标签必须已经在这个 profile 里：标签不能换 profile，不满足时调用以 `USAGE` 失败。
- `tabs` 列表里，属于具名 profile 的标签带 `profile` 字段；`default` 的标签和以前一样，不带这个字段。
- 标签里打开的东西都留在原来的 profile 里：`target=_blank` 链接、`window.open`，以及窗口菜单里的“在新标签页中打开链接”“在新标签页中打开图片”“复制此标签页”和划词搜索。新建标签按钮和 Ctrl+T 打开的是 `default` 标签；当前标签属于别的 profile 时，按钮的提示会写明，旁边的箭头可以直接在这个 profile 里新建。
- 有不止一个 profile 时，窗口的“所有标签”（Ctrl+Shift+A）每一行都写着标签属于哪个 profile。输入它的显示名或名称就能找到，也可以在搜索框旁边只看其中一个。
- `download` 用标签所在 profile 的 cookie 和网络。`auth_status` 每次只查一个 profile，不写就是 default；声明了 profile 时，结果里带 `profile` 和全部 `profiles` 的列表。
- 在窗口里，具名 profile 的标签顶部有一条这个 profile 颜色的线，标题前面显示它的名称。
- `waymark profiles` 列出每个 profile 从国内、国外回显服务查到的公网 IP。侧栏显示当前标签所在 profile 的结果，并提示出口不一致或系统 TUN 对直连的影响。
- 在具名 profile 标签里执行的每一步，ledger 里都记有 `"profile": "<名字>"`。
- 已有的 Playwright 脚本或其他 DevTools 程序可以限时使用某个 profile 和它的登录状态，规则和 agent 一样，你随时可以接管标签页或结束它：见 [external-programs.md](external-programs.md)。

## 隔离了什么，没隔离什么

隔离的：cookie、localStorage、IndexedDB、缓存、Service Worker、给网站的权限，以及网络出口（这个 profile 或某条规则配了代理时）。走代理时 WebRTC 只能走代理那条路（`disable_non_proxied_udp`），网页没法通过它拿到本机地址。走代理的外部 Chrome、Edge、Chromium 也不在本机解析网站域名（`--host-resolver-rules`），域名交给代理。例外是回环地址、代理自身、PAC 规则中直连的主机，以及只接受 IP 的 SOCKS4 代理。走代理的 Firefox 和 Camoufox 关闭 WebRTC 和预解析，直连的保留。在 Waymark 自己的窗口里打开的标签，每个账号也各有一份同样的域名规则（什么时候要等下次启动才生效，见 [proxy.zh-CN.md](proxy.zh-CN.md#这条规则管不到的地方)）。

profile 用 Persona 时，网站看到的设备也是各自的（见下一节）。

## 网站能用这台电脑的什么

窗口标签页里的网站想用摄像头、麦克风、你的位置、桌面通知、剪贴板里的内容、MIDI 设备、所有显示器、你是否在电脑前、本地网络里的设备，或者要修改你为它打开的文件时，会先在它的标签页上问你。每个网站的每一项只问一次，以标签页里那个页面的名义问，回答留在 profile 里。控制台的账号详情里有“网站权限”，点“下次重新询问”就收回一条。

- 你自己的标签页会一直留着这个问题，等你看到它。AI 的标签页只在有人看得见时才问，最多等到一次确认的时限（`safety.confirmTimeoutMs`，90 秒）。超时、标签页在别的标签页后面、或者没有窗口时，网站得到的是“不允许”；这种回答不保存，账本里有记录（`site.permission`）。
- 没有任何工具、命令或请求能代你回答，只能在标签页上按。
- Chrome 不问的，这里也不问：点击后复制、全屏、保持屏幕常亮、受保护的视频。
- Chrome 会说“询问”的地方，这个引擎只能对网站说是或否，所以你回答之前 `navigator.permissions.query` 得到的是 `granted`。摄像头和麦克风的名字在那之前不给。这台电脑的字体列表（`queryLocalFonts`）从不给。
- 用 Chrome、Edge 或别的独立浏览器的 profile，由那个浏览器自己来问、自己管理。

## 身份：Persona 还是本机

每个 profile 呈现两种身份之一，在它跑的每种引擎上都一样（桌面版自己的标签、`chrome`/`edge`、`camoufox`/`firefox`）：

- **Persona**：一台自己的设备，存在 profile 文件夹的 `persona.json` 里：操作系统、platform、UA 和 UA Client Hints（brands、完整版本列表、平台）、CPU 核数、屏幕尺寸和 `devicePixelRatio`、显卡、时区和语言。网站在顶层页面、每个 iframe（包括跨站的）、页面启动的 worker、`window.open` 或 `target=_blank` 打开的页面里看到的都是它，请求头（`User-Agent`、`Accept-Language`、`Sec-CH-UA`、`Sec-CH-UA-Platform`）也是。标签的第一个文档加载之前它就已经生效。它的 Chrome 版本就是引擎自己的：桌面版用自带 Chromium 的版本（`process.versions.chrome`），Chrome 或 Edge 用启动时报告的版本。
- **本机**：这台机器本来的样子：自己的操作系统、屏幕、时区和语言。桌面版里 UA 和 Client Hints 显示为同版本的 Google Chrome，里面没有 `Electron` 和 `waymark-browser`。

Persona 怎么生效：

- **由引擎给出，不靠脚本改写。** UA、Client Hints、语言、时区、核数、屏幕和 `devicePixelRatio` 都走 Chrome 自带的 DevTools 控制项，所以页面、iframe、三种 worker 和请求头一致，页面找不到被替换的 getter。Chrome 唯一没有控制项的是 WebGL 报的显卡名。所以新的 Persona 直接报本机的显卡，页面里没有任何函数被替换；要报别的卡，就得包一层 `getParameter`，网站查得出来（见下文）。
- **有两样属于浏览器而不属于页面：** Service Worker 的脚本（浏览器在 worker 出现之前就去取），以及 SharedWorker 和 Service Worker 读到的 UA。它们由启动参数给出。语言取决于 profile 从哪里出网，而这只有运行中的浏览器能问到，所以换了地方的 profile 会在打开任何网站之前多启动一次浏览器。
- **时区、语言和鼠标也归浏览器自己说，没有窗口时还有屏幕**（0.45 起新建的账号，在 Chrome、Edge 和 Chromium 里）。DevTools 只管得到有会话的标签页：正要离开的页面、Waymark 崩溃或正在更新时的标签页，报的都是这台电脑。现在浏览器启动之前就告诉它，它开的每个进程都一样，没有人连着时也一样。
  - **时区。** Chrome 没有这个启动参数。在 Windows 上它问系统，再到 ICU 的一张表里去查；`ICU_TIMEZONE_FILES_DIR` 指向一个文件夹，里面放着我们的表，查什么都得到账号的时区（`src/browser/persona/zoneTable.ts`）。其他系统上它读 `TZ`。新进程要在启动几毫秒之后才听到时区，所以 DevTools 仍在上面再说一遍。
  - **语言。** `--lang`（Linux 上是 `LANGUAGE`）决定日期和数字的区域设置，也决定浏览器自带文字的语言。这些文字有一部分网页读得到，例如 `validationMessage`，而 DevTools 改不了。所以这个账号的窗口菜单也是账号的语言；想换就改 profile 设置里的 `languages`。Chrome 没有这种语言的文字时用英语。区域设置用的是 Chrome 真有的那种：日本是 `ja`，墨西哥是 `es-419`，因为那里没有哪个 Chrome 会报 `ja-JP`；这样的账号在每种引擎里都这么报。
  - **屏幕。** 没有窗口的浏览器（`browser.headless`）自带一块 800 x 600 的屏幕。`--screen-info` 把账号的屏幕给它，连同缩放。`availHeight` 和 `height` 相同，与有窗口时一样：Chrome 截图时会忽略屏幕边上的任务栏，要是加上，网页就能看到它消失又回来。有窗口的浏览器用的是这台电脑的屏幕，Chrome 没有这样的参数，仍由 DevTools 来说账号的。
  - **鼠标。** 没人坐在跟前的电脑（服务器，或者没有人连着的远程会话）没有鼠标，以前 `(pointer: fine)` 和 `(hover: hover)` 会把这件事告诉每个网站。现在启动时就告诉浏览器：有鼠标，没有触摸屏；手机则有手机的触摸屏（`--blink-settings`、`--touch-events`）。这台电脑自己的触摸屏在账号的窗口里仍然能用，网页收到的是鼠标和指针事件。
  - 每次启动后，Waymark 都会问一遍浏览器自己报的是什么。和账号的值不一样的，仍像以前那样由 DevTools 来说。
  - **以前建的账号**保留网站已经认识的区域设置（`ja-JP`），启动方式也不变。`tests/born_right_e2e.ts` 在有和没有 Waymark 连着的两种情况下打开标签页、iframe 和 worker 来核对。
- **显卡就是这台电脑自己的**，第一次启动时读取。同一台电脑上的新账号因此报同一张卡，和这台电脑自己的浏览器一样；屏幕、核数、时区和语言各不相同。用 `device.gpu` 可以给账号另一张卡，[代价见下文](#自己选设备以及什么时候换)。
- **账号一直用它得到的那张卡。** 0.37 及以前，新 Persona 得到的是本机同架构的另一张卡（WebGPU 会报架构，而且改不了；装 RTX 5060 的机器给出 RTX 5050 到 5090）。这些账号继续用原来的卡。只有引擎显示不了它的时候（文件夹搬到了别的机器，或者当前会话没有显卡驱动），才临时报本机的卡，恢复后又是原来那张。profile 摘要里的 `gpuBasis` 是 `host`（本机的卡）、`family`（给这个账号的另一张）、`set`（在 `device.gpu` 里指定的）、`unsettled`（还没启动过）或 `kept`（原有的）。
- **保持本机原样的：** 内存（`navigator.deviceMemory`）、字体、canvas 和音频输出、HDR 和色域，以及 0.45 以前建的账号的触点数。Firefox 和 Camoufox 仍用脚本应用 Persona。
- 在此之前建的 profile 保留网站已经认识的那张卡（`kept`），即使和 WebGPU 对不上。`profiles --retire NAME` 会换一台新设备，同时退出登录。
- **系统版本就是这台电脑自己的**（0.44 起新建的账号），写法和 Chrome 一样（`Sec-CH-UA-Platform-Version`：Windows 11 24H2 是 19.0.0）。你更新系统后它跟着变，和任何浏览器一样。这样在 Chrome 的窗口里就没有什么要改写的了：UA 和 Client Hints 由浏览器自己说，请求 worker 脚本时各个请求头的顺序也和 Chrome 一致。没有窗口时、在 Chromium 里、以及在桌面版自己的标签页里，仍由 Persona 来说，因为那里的浏览器会报出自己的名字，或者不报 `Google Chrome`。没有窗口时和在 Chromium 里，请求 DedicatedWorker 和 SharedWorker 脚本的 `User-Agent` 会靠前一些；桌面版会自己把请求头排好（见下文）。同一台电脑上的新账号报同一个版本。**以前建的账号保留网站已经认识的版本**（Windows 11 是 15.0.0），升级或恢复备份之后也一样。
- 在 Edge 上，新的 Persona 就显示为 Edge，因为 SharedWorker 和它发的请求无论如何都会这么说。
- **截图不影响身份。** 每个标签页的身份由一个 DevTools 会话持有，所有截图都由它来拍：账本照常留证，网页看到的屏幕不变。只有长页面的 `fullPage` 截图会被网页察觉到一次 `resize`；上一个动作打开的菜单或对话框还在时，只截可见部分并说明。
- profile 的窗口真的以 Persona 的 `devicePixelRatio` 打开（`--force-device-scale-factor`），所以看起来可能比你的其他窗口大或小。如果只是模拟，在某些显示缩放下会读出 1.4999999330593994，滚轮事件的数值也会小于实际滚动距离。桌面版自己的标签页仍是模拟的。

`waymark doctor fingerprint --profile NAME` 在该 profile 的真实浏览器里测量以上各项：`natives`、`gpu_agreement`、`request_parity`、`window_fits_screen`，以及 iframe 和各种 worker 是否一致。

### 桌面版自己的标签页发出的请求

桌面版的引擎发送请求头的顺序和 Chrome 不同，Client Hints 也要由外面的程序来补。从 0.44 起由 Waymark 排好（`src/app/requestHeaders.ts`）：文档、iframe、图片、脚本、`fetch`、表单、事件流、WebSocket 和各种 worker 的请求头，名字和顺序都和同一台电脑上的 Chrome 一致；worker 和 WebSocket 不带 Client Hints；网站用 `Accept-CH` 要浏览器方面的 Client Hints，从下一个请求起就会得到，直到 Waymark 退出。所有账号都是这样。值还是账号原来的那些，页面里的脚本一直读得到。`tests/worker_headers_e2e.ts` 会拿标签页和这台电脑上的 Chrome 对比。

仍然不同的地方：

- `Critical-CH`。网站说某一项必不可少而请求里没有时，Chrome 会把页面再请求一次。这里要到下一个请求才带上。
- 和浏览器无关的几项（内存、窗口宽度、网速、深色模式）网站要了也不会得到；网站转授给别的网站的（`Permissions-Policy`、`Delegate-CH`）也不会给。
- 带 `download` 的链接：引擎不经过 Waymark 直接去取，请求头仍是引擎的顺序。
- 网页脚本自己加的请求头（比如 `x-csrf`），以及预取和 `ping` 特有的几个，可能和 Chrome 差一两个位置，只在网站要过更多 Client Hints 时才会这样。

页面要离开去别的网站时，发出的最后一次上报里，正文和请求头都是账号的时区、语言、核数和浏览器名字。Chrome 和 Edge 里正文也是这样。但 0.44 以前建的账号，这一次上报的请求头可能带上这台电脑真实的 Windows 版本（网站要过这一项时）：那时已经没有任何 DevTools 会话能替它说别的了。

### 网页自己打开的标签页

网页打开、并且还能互相访问的标签页（`window.open`，或带 `rel=opener` 的 `target=_blank`）一开始和打开它的网页在同一个进程里，而 Chrome 每个进程只让一个页面指定区域设置（locale）。0.43 及以前一直由第一个页面占着：新标签页再去别的网站时，最先运行的脚本和 worker 从 `Intl` 和日期里读到的是这台电脑的区域设置，单独用 Chrome 和 Edge 各试 25 次，次次如此。现在谁在用就归谁（`src/browser/persona/localeHolder.ts`）：新标签页在打开第一个地址之前拿到，之后在哪个页面里点击、让哪个页面打开地址，就归哪个。`tests/popup_language_electron_e2e.ts` 在桌面窗口、Chrome 和 Edge 里核对第一个脚本、第一个 worker 和打开它的网页。

在 Chrome、Edge 和 Chromium 里，0.45 起新建的账号用不着这些：浏览器从启动起，每个页面里都是账号的区域设置。对其他账号，以及在桌面版自己的标签页里，下面这些是浏览器不让我们管到的：

- **打开它的那个网页会有一瞬间没有账号的区域设置**，就在新标签页离开这个进程去别的网站的时候：中位数 3 到 4 毫秒，最长 38 毫秒，75 个这样的标签页里有 72 个。那个网页的脚本恰好在这时去读，读到的是这台电脑的。时区、`navigator.languages` 和请求不受影响；同一网站的新标签页也没有这个问题。
- **最近没人用的那个页面**，如果在它打开的标签页还开着时自己跳去别的网站，要等新文档到达时才重新拿到区域设置。试了 30 次，都赶在第一个脚本之前，但没有什么能保证。你在 Chrome 或 Edge 窗口里亲手点击时也一样，因为 Waymark 看不到。
- **Edge 里同一网站的新标签页**，最初 2 到 5 毫秒 `navigator.languages` 是 `en-US`。在设置里选了日语的普通 Edge 也是这样，所以 Waymark 不去改它。

**看页面不算点击。** `navigator.userActivation` 和 `Sec-Fetch-User` 会告诉网站有没有人在页面里点过。0.43 及以前，Waymark 每看一次页面都算一次点击，页面加载后约 300 毫秒就这样了。现在只有真的点击才算，不管是你还是 AI；交给 `evaluate` 的脚本如果自己去点什么，也算（[page-scripts.md](page-scripts.md#presses)，英文）。所以没人点过的页面不能自己开窗口、放声音，离开时也不能弹窗询问，和任何 Chrome 一样。

### 自己选设备，以及什么时候换

不设置时，profile 围绕本机的显卡抽一台设备并一直用它。要自己定，在 profile 设置里写 `device`：

```json
{ "profiles": { "crawl-1": {
  "cookies": { "anonymous": true }, "proxy": "pool:auto",
  "device": { "gpu": ["RTX 5070", "RTX 5080"], "screen": ["1920x1080", "1536x864@1.25"], "cores": [12, 16], "change": "exit" }
} } }
```

| 键 | 取值 |
|---|---|
| `form`、`model`、`orientation`、`input` | `phone` 加上 `Pixel 7` 或 `Pixel 5`：这个 profile 就是那台手机，不接受下面四项。只能用于新建的匿名 profile。见 [Phone profiles](input-port.md#phone-profiles)。 |
| `gpu` | `auto`（默认）：本机的卡；以前给过别的卡的账号保持那张。`host`：一律用本机的卡。`random`：同架构的另一张卡，抽一次就固定，删掉设置后也不变；没有别的卡可选时（Linux，或 Waymark 不认识的架构）仍是本机的。显卡名（`RTX 5070`、`UHD Graphics 630`）、设备编号（`0x2F04`）、架构（`blackwell`），或一个列表：只用和本机同架构的卡；一张都没有时拒绝启动，并列出可用的卡。仅限 Windows。 |
| `screen` | `auto`，或 CSS 尺寸加 DPR：`1920x1080`、`1536x864@1.25` |
| `cores` | `auto`，或 2 到 128 |
| `memory` | `host`，或 2、4、8、16、32。Chrome 没有对应控制项，所以会多替换一个浏览器函数。 |
| `change` | `never`（默认）；`exit`：代理池节点、代理或它背后的地址变了就换；`start`：每次启动浏览器都换；或时间间隔，如 `30m`、`6h`、`2d` |
| `seed` | 种子、profile 名和设置都相同时，按相同顺序给出相同设备；换一台机器也一样，前提是显卡架构相同 |
| `keepSiteData` | `true`：换设备时保留 cookie 和站点存储。不写则新设备从空白开始，否则旧 cookie 会把两台设备连在一起。 |
| `unchecked` | `true`：即使各处互相矛盾，也按设置呈现（实验用） |
| `apply` | `engine`（默认），或 `script`：原有的脚本改写方式（实验用） |

- **只要不是本机的卡，网站就可能查出来。** Chrome 没有显卡名的控制项，只能由每个页面里的一段脚本替 `getParameter` 回答；会检查函数有没有被替换的网站看得出有人改过（三种常见检查都能发现；在我们的靶场上 6 次访问 6 次被认出，用本机的卡是 0 次）。它看不出真实的是哪张卡。用本机的卡也有代价：同一台电脑上的账号报同一张卡，这张卡用的人多时，说明不了什么。账号之间不能报同一张卡、而网站又不检查函数时，用 `random` 或列表。[能自己改显卡名的内核](#引擎与自备内核)不需要脚本。
- 除最后五项外，每个值都可以写成列表，每台设备从中抽一个。`change` 换来的下一台设备和上一台一定不同，除非设置里只剩一种可能；显卡不变，除非 `gpu` 另有规定。
- 非匿名 profile 设置 `change` 会被拒绝：**登录过的账号一直用原来的设备。** 可以手动给它设 `gpu`、`screen`、`cores`、`memory`，这些值只是盖在原设备上，删掉设置就恢复。只有 `gpu: "random"` 抽到的卡，从那以后就归这个账号。
- 浏览器运行期间设备不会变。该换时，profile 一空闲就重新启动，最迟在下一次导航时，标签保留。轮换网关背后的新地址在下次启动时、打开任何网站之前发现，需要开启 `network.checkEgress`。
- 换设备支持 Chrome、Edge 和 Chromium。桌面版自己的标签页只支持固定值。
- ledger 的 `persona.applied` 带 `device`，记录实际呈现的全部内容：显卡、屏幕、核数、内存、`generation`、`seed`、换设备的原因 `changed`，以及出口：走哪条路，和 `sharedExit` 里同一个简短的 `id`。`profiles` 对运行过的 profile 也会显示。两处都不写出口地址；`persona.json` 只留它的加盐哈希，用来判断下一次是不是换了地址。

命令行：`waymark profiles --configure crawl-1 --device "gpu=RTX 5070,RTX 5080; screen=1536x864@1.25; cores=12,16; change=exit"`；`--device ""` 删除设置。MCP：`profiles`，`action: "configure"`，`device` 传对象。

做消融实验时，每组一个 profile：

| 组 | 设置 |
|---|---|
| 关闭 Persona | `"persona": "off"` |
| 脚本改写且矛盾 | `"device": {"apply": "script", "gpu": "RTX 4070", "unchecked": true, "seed": "s"}`，选一张别的架构的卡 |
| 完整 | `"device": {"seed": "s"}` |
| 完整，只变一个因素 | 匿名 profile 上 `"device": {"gpu": "RTX 5070", "screen": "1920x1080", "cores": [8, 12, 16], "change": "start", "seed": "s"}` |

脚本组是用旧方式呈现现在的值；要测旧版本本身，就运行那个版本。

### Persona 还是本机由什么决定

`persona: "auto"` 只在 profile 第一次启动时决定一次，结果存在 profile 文件夹的 `persona-mode.json` 里（`{"mode", "decidedAt", "reason", "version"}`，还有下面说的 `ownSystem`）：

| 第一次启动时 profile 文件夹的状态 | 身份 | `reason` |
|---|---|---|
| 新建的，或者没用来浏览过 | Persona | `fresh-profile` |
| 已经在桌面版自己的标签页里浏览过（里面有 cookie、localStorage、IndexedDB、缓存或 Service Worker） | 本机 | `legacy-identity` |
| 已经在 `chrome`、`edge`、`chromium`、`camoufox` 或 `firefox` 上浏览过（它的 `engine-<名字>` 文件夹里有浏览数据） | Persona | `legacy-persona` |

0.17 之前，桌面版自己的标签页给网站看的是本机，其他引擎给的是 Persona。profile 保持它的账号登录时用的那个身份，这些账号看到的设备不会变。两边都用过的 profile，保持它设定的引擎（`engine`，没有就看 `browser.engine`）当时给的身份：`chrome`、`edge`、`chromium`、`camoufox`、`firefox` 是 Persona，其余是本机。`persona: "on"` 和 `"off"` 会替换这个决定（`config-on`、`config-off`），之后设置改回 `auto` 也保持不变。`waymark profiles --retire NAME`（MCP `profiles {"action": "retire"}`）给 profile 换一个新的 Persona 和新的 cookie，并从下次启动起改用 Persona（`retired`）。

桌面版里，“本机”身份的 Client Hints 也会报 Windows 或 macOS 的版本。0.43 及以前，每台电脑上报的都是 15.0.0（macOS 是 14.0.0）。网站还没见过这个版本的账号，`persona-mode.json` 里会记 `ownSystem`，报这台电脑真实的版本；其他账号继续报网站已经认识的那个。

### 时区和语言（`geo`）

| `geo` | Persona 的时区和语言 |
|---|---|
| `auto` | 用实测出口所在国家的语言和时区。测不到时，用[订阅池](proxy.zh-CN.md#代理池)节点标注地区的。 |
| `domestic` / `international` | 出口国内侧 / 国外侧报告的国家的。 |
| 国家代码 | 这个国家的，时区取主要时区。 |
| `host` | 本机的。 |

profile 启动时，Waymark 通过它自己的网络路径（它的代理、PAC 规则或系统路由）查流量从哪里出去：国内侧问 ipip.net，国外侧依次问 ipinfo.io、get.geojs.io、ipapi.co。这类服务会数一个地址问了多少次，问多了当天就不再回答，所以答案会留着：先向 `www.cloudflare.com/cdn-cgi/trace` 问地址，已经知道所在地的网段（IPv4 /24、IPv6 /48）七天内不再问（`network.placeDays`）。所在地按网段的加盐哈希保存。两侧同时查，最多 4 秒。时区用回显报告的（洛杉矶和纽约都是 `US`）。结果存进 `persona.json`；没查到就沿用已存的 geo。

如果还不知道这个地址的所在地，而那几家都拒绝回答（HTTP 403 或 429，ledger 里是 `egress.place_refused`），ipip.net 和 Cloudflare 仍会给出国家，但没人给出时区。以前在这个国家测到过的 profile 保持原来的时区和位置。从没测到过的：没走代理、而且本机时区属于这个国家，就用本机时区；否则先用该国的主要时区，等有了完整的回答再改。

这几家对不少地址的说法并不一致，每天由谁回答又要看哪几家拒绝。所以一家说过的结果会一直用下去，直到同一家改口，或者 Cloudflare（它总会回答）给出的国家和当时不一样。对同一个地址有两种说法不算搬家，`geoAlignment` 也不会报 `drift`。

使用订阅池节点的 profile 从该节点出去，所以以在那里实测的结果为准，顺序是：这次测到的出口（先看国外侧；两侧不同在这里不算歧义），其次是以前经同一节点测到的结果，只有从未测过的节点才用标签里的国家。服务商的标签只是一种说法：叫 `JP` 却从美国出去的节点，会让 profile 用美国的时区和语言。

profile 运行期间时区不变；出口变了，下次启动时对齐。

订阅池把运行中的 profile 换到另一个节点时，匿名 profile（`cookies.anonymous`）会自动完成这次重启：标签里没有调用在进行、没有人接管、表单里没有未提交内容时，Waymark 停放该 profile，下次使用时按新出口的时区和语言启动，标签保留。最迟在它下一次导航时发生。ledger 记一条 `persona.realign`。可能已登录的 profile 不会因此重启：会话保留，报告为 `drift`，`driftAction` 说明怎么处理。桌面版自己的（Electron）标签也只报告。

`auto` 下，如果国内侧和国外侧从不同国家出去（按规则分流的 TUN 或代理，国内网站走一条路，其他走另一条），网站看到哪一侧取决于网站本身。这时 profile 保持本机的时区和语言，报告为 `ambiguous-split-egress`；这种 profile 请把 `geo` 设为 `domestic`、`international` 或国家代码。

Persona 还有自己的 `navigator.geolocation` 位置，网站获准定位时拿到的不是本机位置。它是出口城市周围 150 到 550 米的一个固定点，每个 profile、每次安装都不同。出口检查没有给出城市时，用该国主要城市附近的点（Waymark 有 55 个国家的数据，且只用于该国主要时区）；其他情况浏览器回答"位置不可用"。`geo: "host"` 保持本机位置。

### 习惯：一个 profile 怎么打字、怎么移动鼠标

每个 profile 打字和移动鼠标都像同一个人：每分钟打多少词、按键按多久、相邻按键多常重叠、指针多快、路径多弯。这些在 profile 第一次使用时按一个种子抽取一次，种子存在 profile 库（`profiles.sqlite`）里；重启、进回收站再恢复、更换设备之后都不变。两个 profile 各不相同，复制出来的 profile 也和原来的不同。旧版本里已有的 profile 在下次使用时得到习惯，其他内容不变。

人与人之间的差别取自公开发表的研究：168,960 名打字者（Dhakal 等，CHI 2018），以及 Soukoreff 和 MacKenzie（2004）汇总的鼠标研究。任何 profile 都不会比以前的 Waymark 打得慢（约每分钟 41 词）。

手工设置的数值始终优先：`browser.typing`、站点规则、`profiles.<name>.typing`、单次调用的 `typing`，以及 `browser.mouse`。`normal`、`fast`、`burst-paste`、`instant` 这几档保持自己的数值。触屏手机一次性填入文字，没有打字速度。控制台在 profile 的菜单里显示它的设备和打字速度。

### 列表里显示什么

`profiles`（`waymark profiles`、`GET /api/profiles?profile=NAME`）只读，不写 `persona.json` 也不写 `persona-mode.json`。每个 profile 有：

- `identity`：当前进程中引擎为该 profile 报告的最近一次应用记录：`{"mode", "reason", "engine", "applied": true, "lastAppliedAt", "engineChrome"}`。无记录且没有标签时为 `"reason": "not-launched"`，无记录但已有标签时为 `"reason": "not-applied"`。这不是每个标签各自的状态。引擎的 Chromium 比本机稳定版 Chrome 落后两个大版本或更多时，`identity.engineFreshness` 为 `stale`，否则为 `current`；任一版本未知时没有这个字段。
- 在服务器模式（包括无头模式）下，显式指定 `chromium` 会使用服务器为每个 profile 建立的 Chromium 上下文。它沿用原 profile 目录，不另建 `engine-chromium` 子目录。启动事件 `browser.launch` 的 `detail.route` 为 `"server-profile"`。该字段只描述路由；身份是否已应用请另看 `identity.applied`。
- `geoAlignment`：`aligned`（Persona 的国家就是流量出口所在国家，或订阅池节点的地区）、`explicit`（就是 `geo` 指定的国家）、`host`、`ambiguous-split-egress`、`drift`（流量现在从另一个国家或时区出去；下次启动时对齐，ledger 记一条 `persona.geo_drift`，`driftAction` 说明怎么处理），或 `unverified`（还没查到出口）。
- `signInWarning`（Windows，且 profile 用 Chrome、Edge 或 Chromium、不是匿名 profile）：只在 Waymark 所在会话的 Windows 数据保护不可用时出现。这时这些浏览器会显示已登录，却不把 Cookie 写入磁盘，登录在浏览器关闭后就没了。Waymark 用一次随机字节的加密、解密来检查，不保存任何内容。`waymark doctor` 报告为未通过，设置里的 profile 卡片会显示，请人登录的求助也会说明。Waymark 不会自己保存这些 Cookie：那需要加密存储，不能用明文代替。
- `observedRoute`（开启 `network.checkEgress` 且 `geo` 是国家代码时）：已有的出口检查看到流量从哪里出去，与选择并列报告，不替代选择。`status` 为 `match`、`mismatch`（看到一个国家，但不是配置的那个）、`split`（两侧不一致，不知道网站看到哪一侧）或 `unknown`（没有一侧给出国家）。`geoAlignment` 仍是 `explicit`，Persona 不变；mismatch 说明该检查的是线路，不是选择。不开 `checkEgress` 时不探测，也没有这个字段。
- `nodeExit`（使用订阅池节点的 profile）：`{"node", "label", "measured", "status", "observedAt"}`，节点标签里的国家，以及实测从哪个国家出去。`status` 为 `match`、`mismatch`（标签不对，profile 以实测为准）或 `unknown`（还没测过，或标签里没有国家）。用 `region:XX` 选节点时仍按标签。
- `persona`：Persona 摘要（只在 Persona 身份下有）：运行中的浏览器正在呈现的，或未运行的 profile 下次启动会呈现的。设置在上次启动后改过时，列表会通过该 profile 自己的代理查询出口，不启动浏览器。下次启动的时区与当前不同时会出现 `nextGeo`。以及带每侧国家的 `egress`。`egress.mismatch` 表示两侧从不同出口出去。一侧走 IPv6、另一侧走 IPv4 时（`dualStack: true`），地址必然不同，改按国家判断；缺少任一侧的国家时为 `null`。
- `egress.dns`（走代理且正在运行的 profile，开启 `network.checkEgress` 和 `network.checkDns` 时）：替该 profile 的浏览器解析一次性域名的解析器，`{"resolver", "country", "status"}`。`match` 表示它在流量出口所在国家。`mismatch` 表示在别处：可能是本机的解析器，也可能是出口使用的公共解析器。
- `sharedExit`（只在有其他 profile 走同一个出口时出现）：`{"id", "with", "measured", "overLimit"}`。网站把这些 profile 算成一个访客，访问上限也合在一起算（见 [proxy.zh-CN.md](proxy.zh-CN.md#几个-profile-共用一个出口)）。

引擎每次应用某个 profile 的身份，ledger 都记一条 `persona.applied`，包括引擎、它的 Chrome 版本和 geo 对齐结果。Waymark 自己的窗口（窗口框架、控制台、通知）用单独的会话，不带任何 profile 的身份。

### 引擎与自备内核

在 **设置 → 通用 → 浏览器模式** 里，先选新账号默认值或一个具体账号，再选择模式并保存。
默认值只在创建账号时使用，不改已有账号。创建时手动指定的引擎优先。

- **原有策略**：恢复账号原来的引擎选择和规则。
- **兼容补丁模式**：保留原有兼容补丁。使用 Chromium 时不替换成本机指定的内核。如果本来就没有指定内核，效果可能和原有策略相同。
- **内核模式**：使用本机已配置并校验的内核，浏览数据单独存放，可能要重新登录。切回原有策略时保留两边的数据目录。先关闭这个账号的标签页，包括已挂起的页面。同步中的账号不能切到本机内核，研究专用构建也不能用于账号。

要开放内核选项，在可信启动配置中写入 `browser.modeKernel`，格式与下方示例中的 `browser.kernel` 相同，包含本机路径和可信的 SHA-256。配置后重启该实例。控制台不能上传程序或指定新路径、摘要。文件缺失或被替换时，启动会停止，不会换另一个浏览器继续。仅配置过旧字段 `browser.kernel` 时可以沿用它。新接入建议使用 `modeKernel`，这样不会改变旧 Chromium 账号的启动方式。

命令行可用 `waymark profiles --configure work --browser-mode compat`，切换内核或还原时分别改为 `kernel` 或 `original`。账号的模式选择只保存在本机。

Waymark 从一个注册表认识各引擎（`src/browser/engine/EngineProviderRegistry.ts`，描述在 `src/browser/engine/providers/`）：装在哪里、什么版本、能做什么。版本每个可执行文件只读一次，文件变了（例如浏览器升级）才重读。Camoufox 和 Firefox 的 Persona 在 User-Agent 里用已安装引擎的版本。`waymark doctor` 列出各引擎及版本，Chromium 系引擎落后本机 Chrome 两个大版本或更多时标为过旧（stale）。

默认仍用 Chrome 和 Edge。[Windows 研究版](../kernel/README.md)仅用于单独标记的实验目录，不要给已登录的账号使用。另有独立的自备内核入口，适用于选择 `chromium` 引擎的账号：

```json
{ "browser": { "kernel": { "path": "D:/kernels/moltskin/chrome.exe", "sha256": "<64 位十六进制>" } } }
```

- 探测和启动前重新读取主程序，核对 SHA-256 与 `sha256` 是否一致，即使文件大小和修改时间没变也一样。请从独立可信来源获取摘要，使用只读安装目录。主程序摘要不覆盖旁边的动态库，也不能阻止本地并发替换。
- Waymark 不下载内核：`url` 一律拒绝（http、file 和任何主机；这一版允许的主机列表为空）。
- Waymark 对每个文件问一次 `--version --moltskin-capabilities`，只传回答里为它具备的能力（`kernel.fontFilter`、`kernel.webglFamilies`、`kernel.canvasNoise`、`kernel.audioNoise`、`kernel.webrtcPublicIp`）给出的开关。回答格式为 JSON `{"capabilities": {"kernel.fontFilter": "--开关"}}` 或每行 `kernel.fontFilter=--开关`，其他内容忽略。内核自己处理 WebGL 名称或画布、音频噪声时，Persona 中对应的脚本不再注入。

### 隔离运行（`isolation`）

评测框架等需要完全掌控一次运行的网络和 worker 时，可以让 profile 以隔离方式启动（默认关闭）：

```json
{ "profiles": { "eval": { "proxy": "http://127.0.0.1:8899", "isolation": { "serviceWorkers": "block", "extraArgs": ["--proxy-bypass-list=<-loopback>"] } } } }
```

- `serviceWorkers: "block"`：页面调用 `navigator.serviceWorker.register()` 会以 `SecurityError` 被拒绝，该 profile 以前注册的 worker 也被绕过，所以请求拦截能看到所有请求。Camoufox 和 Firefox 改为关闭 `dom.serviceWorkers.enabled` 偏好。
- `extraArgs`：只接受白名单里的启动开关。目前只有 `--proxy-bypass-list=<-loopback>`，让 `localhost` 和 `127.0.0.1` 也走配置的代理而不是绕过它（Gecko 上为 `network.proxy.allow_hijacking_localhost`）。其他开关在读取设置时就被拒绝，并列出允许的开关。
- `browser.isolation` 为没有自己设置的 profile 统一设置；进程内嵌入时在配置里传同一个键。
- 在 profile 的浏览器启动时生效：Chrome、Edge、Chromium、Camoufox、Firefox。桌面应用自己的 Electron 标签页不受影响。
- `waymark status`（`GET /api/status`）在 `isolation` 下列出以隔离方式启动的 profile 和实际生效的值。

## 数据、删除、改名

- 桌面版里，每个 profile 的数据都在它的 `userDataDir` 里（默认 `APP/data/electron-profile/profiles/<名字>`），也包括它自己的 `waymark-session-cookies.enc`；`default` 仍然是 `APP/data/electron-profile/`。
- Chrome 驱动（`npm start`，由 Playwright 启动 Chrome）下，每个具名 profile 是放在同一位置的一个独立 Chrome profile，第一次用到时才启动。
- 从设置里删掉一个 profile 不会删它的数据。已经开着的标签在 Waymark 重启前照常工作；重启以后再按名字要它，会被拒绝，并给出现有 profile 的列表。要删数据就删掉对应的文件夹。给 profile 改名等于新建一个空的：先把旧文件夹改成新名字（或者把 `userDataDir` 指向旧文件夹）。
- 标签使用某个 profile 或 Waymark 检查其出口时，Waymark 打开该 profile 的存储。

## 在另一台电脑上接着用

在某个 profile 的菜单里点**保持同步**，或执行 `waymark sync enable 名称 --folder 文件夹`，它就会在你的几台电脑之间保持一致：内容先在本机加密，再经过你自己的文件夹、共享或存储桶（[sync](sync.md)）。它在一台电脑上开着时，另一台电脑不会打开它。

## 从已安装的浏览器导入

`cookies {"action": "sources"}`（`waymark cookies sources`）列出这台电脑上的浏览器。导入只把你点名的内容放进 profile，不改动被读取的浏览器：

```json
{"tool": "cookies", "action": "import", "fromBrowser": "chrome", "domains": ["example.com"], "profile": "work", "parts": ["cookies", "storage"]}
```

```bash
waymark cookies import --from-browser chrome --domain example.com --profile work --parts cookies,storage
```

| 部分 | 导入什么、怎么导入 |
|---|---|
| `cookies` | 默认只导入这一项：这些域名以及它们登录用的域名的 Cookie。App-Bound（`v20`）的，以及 Linux 钥匙串打不开的，会计数并跳过。 |
| `storage` | `domains` 里各网站的 `localStorage`、`sessionStorage` 和 IndexedDB，必须写明域名。很多网站的登录状态存在这里。条目是追加的，同名数据库会被替换；中途失败会恢复原样。`sessionStorage` 属于某个标签页：返回的 `page` 就是带着它、一直开着的那个标签页，要在它里面打开网站。 |
| `bookmarks` | 放进以来源命名的文件夹，profile 里已有的不重复添加。只要 `http` 和 `https`；写了 `domains` 就只要这些网站的。 |
| `history` | 追加访问记录，每条只加一次；写了 `domains` 就只要这些网站的。profile 得先有自己的历史记录，打开过一个网页就有了。 |

- 书签和历史要写进已关闭的浏览器的文件里。先让 profile 休眠（`profiles {"action": "park", "profile": "work"}`）；浏览器还在运行时，返回里会说明。
- Waymark 读的是临时文件夹里的副本，用完就删。只复制上面这几项，从不碰 `Login Data`、`Local State`、`Preferences` 和扩展的数据，也不会跟随来源 profile 里的链接。
- 某一部分没有导入时，`storage.skipped` 或 `bookmarks`、`history` 里的 `skipped` 会写明原因。这些不导入：网站嵌在别的网站里时存的内容、网站设为不可导出的密钥、Electron 引擎的 profile 的网站存储，以及 Firefox 除 Cookie 以外的内容。
- IndexedDB 由一个没有窗口、不联网的浏览器读取，它的版本不会比写入时的旧。
- 在 Linux 上，密钥通过 `secret-tool`（`libsecret-tools` 软件包）从登录钥匙串取得。
- 返回内容和审计日志只有网站、数量和原因，没有任何值。

## 扩展程序

扩展程序只安装一次，放在 `data/extensions/<id>/`；每个账号列出自己的浏览器要加载哪些：`waymark profiles --configure work --extensions ID,ID`。没有列出的账号一个也不加载，别的账号的扩展不会进来。

- 安装：`waymark profiles --install-extension 文件`，接受带 `manifest.json` 的 `.zip`，或 Chrome 应用店的 `.crx`（检查签名）。`--list-extensions` 列出已安装的扩展和加载它们的账号，`--remove-extension ID` 删除没有账号在用的扩展。
- ID 不变：Waymark 在每个 manifest 里写入 `key`，再装一次同一个包，ID 和存储都保持不变。
- 会被拒绝的包：条目跳出目录（`../`）或是链接、解压后超过 200 MB 或超过 20000 个条目、签名不符、`key` 不是公钥。拒绝时不留下任何文件。
- Google Chrome、Edge、Chromium 都能用。Google Chrome 137 及以后的版本不再接受 `--load-extension`，Waymark 在每次启动后、打开第一个页面之前把扩展交给它；扩展的 ID 和数据在重启后不变。Chrome 拒绝某个扩展时，账号照常启动，并说明原因（`branded-chrome`）和替代办法。
- 只有人可以安装、删除和分配扩展；要让 agent 也能做，在设置里把 `extensions.agentInstall` 设为 `true`。

## 多个 agent 同时用

每个 agent 和以前一样在各自的标签里干活；profile 是标签的属性，跟 agent、会话都无关。两个 agent 可以同时在两个 profile 的标签里工作。agent 的“当前标签”（不写 page 时）是它上次用过的标签，不管它在哪个 profile 里。所以用了多个 profile 时，给 `navigate` 带上 `profile`，或者每次调用都写明标签 id。

## 限制

- 不用桌面版时（Chrome 驱动），Waymark 自己发的请求（download、auth_status 探测）走的是 Node 的网络，不认任何代理：设置里应该走代理的地址（包括跳转到的地址）会被拒绝，不会改成直连发出去：`download` 报 `USAGE`，`auth_status` 写在那个网站的 `error` 里，它的 `cookies` 模式不发请求，照常可用。桌面版没有这个限制。
- 每个 profile 是一个 Chromium 存储分区，占的内存和普通标签一样，随它开着的标签数量增长。
