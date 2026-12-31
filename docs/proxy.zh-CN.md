# 代理分流

[English](proxy.md)

默认情况下 Waymark 跟随系统代理，和以前一样。配置了代理规则后，它按地址逐个决定怎么走：境内站点和内网直连，境外站点走本地代理，两类页面可以在同一个窗口里同时打开。

## 设置

写在设置文件里（桌面版是 `APP/data/electron-settings.json`）：

```json
{
  "proxy": {
    "default": "direct",
    "rules": [
      { "match": ["*.t.me", "*.telegram.org", "*.reddit.com", "*.instagram.com", "*.x.com"], "server": "http://127.0.0.1:7890" },
      { "match": ["*.corp.example", "*.linux.do"], "server": "direct" }
    ]
  }
}
```

| 键 | 含义 |
|---|---|
| `proxy.rules` | 按顺序检查，第一条 `match` 命中地址主机名的规则说了算。`match` 可以是一个主机模式，也可以是一组。 |
| `proxy.rules[].server` | `direct`，或者一个代理：`http://host:port`、`https://host:port`、`socks5://host:port`、`socks4://host:port`、`http://用户名:密码@host:port`。 |
| `proxy.default` | 没有规则命中的地址走哪：`system`（系统代理，默认值）、`direct`，或者一个代理。 |
| `profiles.<名字>.proxy` | 某个 profile 自己的代理（[profiles.zh-CN.md](profiles.zh-CN.md)）：这个 profile 的所有地址都走它，规则也不再起作用。 |
| `proxy.directHosts` | 在所有 profile 里都不走代理的网站，不管代理是什么，见[下文](#不走代理的网站)。 |
| `profiles.<名字>.directHosts` | 同上，只对一个 profile 生效。 |

主机模式：`example.com` 只匹配这一个主机；`*.example.com` 匹配 `example.com` 本身和它的所有子域名；其他位置的 `*` 和 `?` 是通配符（如 `cdn?.example.com`）；单独一个 `*` 匹配所有主机。只写主机名，不要带协议、端口或路径。

### 一个地址走哪个代理

1. 本机回环地址（`localhost`、`127.*`、`::1`，也就是 Waymark 自己的页面）永远直连。
2. 主机名在 `proxy.directHosts` 或这个 profile 的 `directHosts` 里，直连。
3. 标签所在 profile 配了 `proxy`，就走它。
4. 否则走第一条命中的规则。
5. 否则走 `proxy.default`。
6. 否则走系统代理。

为什么没有“给单个标签设代理”的参数：Chromium 的代理是按浏览器 session 设置的，不能按标签设，而标签的 cookie 也存在 session 里。要给一个标签单独配代理，就得给它单独建一个 session，它的 cookie 也就和所在 profile 分开了，而 profile 本来就是干这个的。所以代理挂在 profile 上；一个任务里要访问走不同线路的站点，用按主机名的规则就够了。想让每个账号各用一个出口，就给每个账号建一个 profile，各配自己的 `proxy`。

## 不走代理的网站

内网网站的地址只有自己的网络认识，外面的代理到不了，所以网站明明开着，页面却打不开。系统代理的例外名单只看网址里的名字，从不看它背后的 IP，Chrome 的也一样：内网网站只有名字被人写进名单才会绕过代理。

把这类网站写进名单：

```json
{
  "proxy": { "directHosts": ["*.corp.example.com", "10.0.0.0/8"] },
  "profiles": { "work": { "proxy": "system", "directHosts": ["git.example.com"] } }
}
```

- 每一条是一个主机名、`*.` 加域名（包含这个域名本身），或者一个 IPv4 网段（前缀至少 8 位）。网段只管直接用数字写的地址（`http://10.1.2.3/`），不管解析到那里的名字：Waymark 不会为了选路去解析名字。单独一个 `*` 不接受，那等于 `proxy: "direct"`。
- **这些网站会看到这台电脑的真实 IP。** Waymark 不会自己往名单里加东西。
- 只对一个 profile：`profiles {"action": "configure", "profile": "work", "directHosts": ["git.example.com"]}`，或 `waymark profiles --configure work --direct-hosts git.example.com`，或控制台“账号”页的 **…** 菜单。名单每次整个替换，这个 profile 的浏览器会重新启动。
- 对所有 profile：`network {"action": "settings", "directHosts": [...]}`，或控制台“代理”页。应用自己的标签页立即生效；正在运行的浏览器到下次启动才用新名单，`afterRelaunch` 会列出这些 profile。
- 系统代理、自己的代理、代理池和规则都适用，每种引擎都一样。没有浏览器能一边跟随系统代理一边带自己的名单，所以两样都有的 profile 会经过 Waymark 的本地代理桥，每次连接都现问系统。如果问不出系统的答案（没有桌面应用时遇到自动配置脚本），代理桥返回 `502`，不会改走直连。

## 代理池

把机场订阅和单个节点放进 Waymark，再指定每个 profile 从哪个节点出去。全部即时生效，不用重启。三种用法做的是同一件事：

- 界面：控制台的**代理**和**账号**两页。
- MCP：工具 `network`。
- HTTP：`POST /api/network`，请求体与 MCP 参数相同。

| `action` | 参数 | 作用 |
|---|---|---|
| `status` | | 订阅、各地区节点数、每个 profile 当前的出口 |
| `nodes` | `region`、`query`、`alive`、`limit` | 列出节点，快的在前 |
| `add` | `url` 或 `nodes`，`insecure` | 加订阅，或加节点链接（一行一个，也可以是 Clash 的 `proxies` 列表）。读不出节点时什么也不保存。`leftOut` 写明哪些节点没加、为什么，`ignored` 写明链接里哪些参数用不上 |
| `remove` | `subscription` 或 `node` | 移除订阅，或自己加的节点 |
| `refresh` / `test` | `test` 可带 `region`、`node` | 重新读取订阅 / 测延迟 |
| `assign` | `profile`、`node` | `node` 是 `auto`（最快的）、`region:US`（某地区里最快的）、节点名，或 `direct`、`system`（离开代理池）。profile 不存在时会新建 |
| `rotate` | `profile` | 在同一范围内换一个节点，用于 `auto` 和 `region:` |
| `settings` | `failover`、`refreshMinutes`、`directHosts` | 见下表；[不走代理的网站](#不走代理的网站)不需要代理池 |

让一个窗口走指定的节点：

```json
{"tool": "network", "action": "assign", "profile": "shop-us", "node": "region:US"}
{"tool": "windows", "action": "create", "profile": "shop-us", "url": "https://example.com"}
```

- 在代理池里换节点，本机端口不变，浏览器和标签页都留着；经旧节点的连接会被断开，后面的请求都走新节点。新节点先测一次，不通就不换，并报告出来。
- 进入或离开代理池要重新启动这个 profile 的浏览器，会关掉它的标签页。
- 别的 profile 的端口和节点不受影响。
- 选了节点却连不上时，页面打不开，不会改走直连。
- 订阅里有内核不认的节点时，只去掉那几个，其余照常使用。如果内核一个都不收、又不说原因，你自己的节点就不带[公开列表](#谁都能读的公开列表)继续工作。
- 订阅读不到时，保留原有的节点，一分钟后再试；还是读不到，间隔就越来越长，最长到 `refreshMinutes`。网页列出的名单只读到一部分时，原有的节点也先留着，没读到的按同样的办法再试。

### 谁都能读的公开列表

有些网站每天早上发一份免费节点，谁都能用。这种节点的主人看得到访客去了哪里，没有加密的网页还可能被改动，所以 Waymark 把它们单独放。用**公开列表**的方式添加（控制台“代理”页 → 添加 → 公开列表，或 `network {"action": "add", "public": true, "url": "https://…"}`）：

- **只给不保留登录的账号用**（`cookies.anonymous: true`，账号叫什么名字不算数）。登录用的账号不会分到这种节点：自动选、按地区选、换节点都不会，点名指定也会被拒绝。账号改成保留登录后，会立刻离开公开节点；在你自己的节点有一个能用之前，它的网页打不开。你的订阅里也有的节点，算你自己的。
- **填网页，不要填文件。** 文件的地址过几天就失效。填每天发新文件的网页或它的 RSS，Waymark 每次刷新时读最新的 20 份（`latest`），留下还能用的。
- **不会通向你的内网。** 地址在这台电脑或它所在网络里的节点会去掉；域名如果解析到那里，就当作不存在。你自己的节点不受这个限制。
- **排在所有事情后面。** 读列表、测节点都在后台进行，你的账号不用等。
- **没人用，就什么都不发。** 代理池上没有账号、采集用的访客又都在两次运行之间休息时（`status` 里是 `resting`），不读列表，也不测节点。下一个需要节点的会等几秒，等列表读完、节点测过。
- 不写 `public` 时，只列出别的列表的地址会自动加成公开列表。里面有节点、却没能当成订阅读出来的，会被拒绝（`feed-not-public`）：它可能就是你的机场，只是刚才出了问题。
- 给这种账号选节点时可以用 `public`：公开节点里最快的。[现成的采集](strategies.zh-CN.md)会自己用这些节点。

**节点真正从哪里出去是量出来的**，所有节点每天在后台量一次。名字只是别人写的：这样一份列表里能用的 116 个节点，48 个的名字和实际国家不一样，加起来只有 41 个出口地址。`region:US` 有实测就按实测。`status` 会说能用的节点一共有几个不同的出口地址，因为网站是按出口地址认访客的。

### 写在设置文件里

也可以在本地设置文件中写好订阅和 profile 代理，启动时读取：

```json
{
  "network": {
    "subscriptions": ["https://provider.example/subscription?token=YOUR_TOKEN"],
    "refreshMinutes": 60,
    "failover": "same-region",
    "nodeRegions": { "Singapore A": "SG", "Singapore B": "SG" }
  },
  "profiles": {
    "work": { "proxy": "pool:auto" },
    "travel": { "proxy": "pool:Singapore A" }
  }
}
```

| 键 | 含义 |
|---|---|
| `network.subscriptions` | HTTP(S) 订阅 URL。支持 Clash YAML 的 `proxies` 列表，以及明文或 Base64 编码的分享链接（`ss`、`vmess`、`vless`、`trojan`、`hysteria2`/`hy2`、`tuic`、`anytls`、`wireguard`、HTTP(S) 和 SOCKS5）。URL 在下次启动时加密（[密钥存储](secret-store.zh-CN.md)）；订阅失败时，日志只记录它在列表中的序号。 |
| `network.nodes` | 自己加的节点，最多 256 个，每个是一条分享链接，或写成 JSON 文本的 Clash 代理。同样会加密。链接要求不检查服务器证书的（`insecure=1`、`skip-cert-verify`），要带上 `insecure: true`，或在控制台点“仍然添加”才会加进去：中间的人可能看到经过它的内容。订阅和公开列表里的节点一律检查证书；`nodes` 里这种节点会标 `certificate: "refused"`。 |
| `network.publicLists` | [谁都能读的公开列表](#谁都能读的公开列表)：`[{"url": "https://…", "latest": 20}]`。里面没有秘密，所以不加密。同时写在订阅里的地址，只算公开列表。 |
| `network.refreshMinutes` | 订阅和列表多久读一次，单位为分钟，默认 `60`；没有人用代理池时不读。订阅服务不可用时，Waymark 可用上一次有效的节点列表启动。 |
| `network.failover` | 默认 `off`。设为 `same-region` 后，选中的节点健康检查失败，而且在别的节点有回应时再查一次仍然失败，Waymark 才换到同地区的健康节点。审计事件为 `network.node_changed`。业务网站的响应不触发换节点。 |
| `network.nodeRegions` | 节点名到地区代码的映射。显式设置优先于节点的 `region`、`country` 或旗帜。无法识别地区时不跨地区切换。 |
| `network.checkEgress` | 默认为 `true`。设为 `false` 可关闭公网 IP 自检，也不再实测代理池的节点从哪里出去。 |
| `network.checkDns` | 默认为 `true`。自检时还会向 `edns.ip-api.com` 查询，走代理的运行中 profile 由哪个解析器解析域名。设为 `false` 可关闭这一项。 |
| `network.placeDays` | 默认为 `7`。出口地址的国家、时区和城市记住几天。这样频繁启动 profile 时，不会把查所在地的服务每天给一个地址的次数用完。过了这个天数会重新问；没人回答时，原来的结果最多再用到第 30 天。`0` 表示每次启动都问。 |
| `network.maxProfilesPerExit` | 默认为 `1`。一个出口最多分给几个 profile，见[下文](#几个-profile-共用一个出口)。 |
| `network.maxBridgeConnections` | 所有 profile 经本地代理桥同时打开的连接总数。不设时按使用代理桥的 profile 数计算，每个 512 条，多于一个浏览器会打开的数量；`0` 表示不限。超出时新连接得到 `503`。修改后立即生效。 |

`pool:auto` 在 profile 首次使用节点池时分配健康节点，并在重启后保留分配。`pool:region:US` 用该地区最快的节点，不通时在同地区内更换。`pool:<节点名>` 选择指定节点。无法选择节点时，该 profile 不回退到直连。

首次使用时，Waymark 将匹配当前平台的 [mihomo 发布包](https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.34) 下载到 `APP/data/network`，校验 SHA-256，然后启动自己的代理进程。监听端口只绑定在回环地址。内核退出时 Waymark 会重启它；Waymark 退出时会停止内核。托管 profile 不依赖 Clash 或其订阅缓存。备用或离线内核来源、Windows 代码完整性导致的启动失败、节点池状态和已批准的节点域名解析器，见 [managed-pool.zh-CN.md](managed-pool.zh-CN.md)。

## 检查 profile 出口

运行 `waymark profiles`，或选中标签页后查看侧栏的**网络出口**。Waymark 通过当前 profile 查询 `myip.ipip.net` 和 `api.ipify.org`，探测不发送该 profile 的 cookie。两处 IP 不同会标记为**出口不一致**；查不到的结果单独显示。探测结果最多缓存十分钟。出现**系统 TUN** 时，Waymark 设为 `direct` 的流量仍可能受系统隧道路由影响。

## 几个 profile 共用一个出口

一个出口后面有几个 profile，网站看到的都是同一个地址。所以从同一个地址出去的 profile，Waymark 按一个算：每个站点的访问上限、两次访问的间隔、被拒绝后的暂停，都由它们共用。多加一个 profile 不会多出访问次数。

是不是同一个出口，由出口检查得知。两个本地端口通向同一个地址，算同一个出口；两个 profile 用同一个代理，登录名和密码也一样，也算。同一个网关上换了用户名或密码，就各算各的出口，除非查到两者从同一个地址出去。地址只以加盐哈希保存。`waymark profiles`、`profiles` 和 `network` 工具以及**账号与代理**页面，都在 `sharedExit` 里列出其他 profile：

```json
"sharedExit": { "id": "3f0c9a51d2be", "with": ["shop-2"], "measured": true, "overLimit": true }
```

只有当一个出口上的 profile 少于 `network.maxProfilesPerExit` 时，才能再分给新的 profile。默认是 `1`。给 profile 换另一个代理地址之前，Waymark 先通过这个代理问一次回显服务，看它从哪里出去，最多 4.5 秒（`network.checkEgress` 为 `false` 时不问）。出口已被占用时，调用以 `EXIT_IN_USE` 失败，`profiles` 列出是谁在用，什么都不改。

- 以前就共用出口的 profile 照常工作，也能修改。它们带有 `overLimit` 标记，控制台会提示。手写在设置文件里的路由也一样。
- `direct`、`system` 和没有写 `proxy` 的 profile 走这台电脑自己的网络。它们会显示成一组，但不会被拒绝。
- `pool:auto` 和 `pool:region:US` 会选还没有 profile 使用的节点，可选的节点全被占用时才拒绝。
- 有些代理让国内站点直连、其他站点走不同地址。它们共用访问上限，在这里仍算两个出口。
- 代理没有回答检查时不会拒绝。以后发现它与别的 profile 共用出口，列表会显示出来。

可以调大的理由：自己运营的几个账号要分开登录，语言或地区检查需要各自的存储，或者测试数据要和正式数据分开。想多访问同一个站点不是理由，因为次数是合在一起算的。这项设置在启动时读取：

```json
{ "network": { "maxProfilesPerExit": 2 } }
```

## 哪些请求走代理

**按账号设置必须走代理的请求，代理不可用时会被拒绝。** 下面列出了仍可能直连或在本机查询域名的情况。

标签和它所在 profile 发出的一切请求：页面加载、页面自己发的请求、WebSocket、`download`，还有 `auth_status` 的探测请求。后两种由 Waymark 自己发出，不管这个 profile 用的是哪种浏览器，走的都是它的代理；标签开在窗口里时，用的还是标签的那个浏览器 session，cookie 和 TLS 也一样。走代理时 WebRTC 只能走代理那条路。本机回环地址始终直连。

标签栏里的网站图标也算在内。标签开在窗口里时，由标签自己的 session 去取，和 Chrome 的取法一样；Chrome 和 Edge 自己会取，窗口从它们的 profile 文件里读，第一次打开某个网站后大约十秒才有。Waymark 自己的页面（标签栏、控制台、提示卡片）不从任何网站加载东西：页面策略只允许 Waymark 自己的内容，它们用的 session 也只连得到这台电脑和 Waymark 监听的地址。

有两道检查。`tests/all_exits_e2e.ts` 在本地测试环境里核对 Node 的连接事件和 Chromium 的网络日志。`scripts/exit-gates.mjs` 检查调用已知联网接口的源文件是否登记了目的地和路由。后者用于代码审查，不能代替系统防火墙，也不能核实已登记文件里每次调用的实际目的地。

### 这条规则管不到的地方

**路本身**

- 代理要从这台电脑连过去，代理自己的域名也在这里查。
- 你指定绕开代理的主机（`directHosts`、写成 `direct` 的规则），以及这台电脑自己。
- SOCKS4 代理只收 IP 地址，不收域名，所以域名在这里查。请改用 SOCKS5。
- 没有自己代理的账号（`system`、`direct`）和这台电脑上的普通浏览器一样，WebRTC 和域名查询也是。
- 在 Waymark 自己的窗口里打开的账号，如果这次启动后已经用过、之后才第一次设代理：页面立刻走代理，但页面只是提示了一下的域名（`dns-prefetch`、通话用的服务器）在重启 Waymark 之前仍可能在这里查。改设置时的回复会说明这一点。设了 `browser.memory.networkServiceInProcess: false` 时，窗口里的账号都是这样。
- 页面打不开时，Waymark 可能会看一下你内网里的某个地址不走代理能不能连上（见[下文](#代理出问题时)），不会向它发送任何内容。
- 如果你用自己的浏览器打开控制台，在里面点网站链接，就会在那个浏览器里打开；在 Waymark 的窗口里点，则在账号里打开。

**Chrome 和 Edge 自己要的东西。** 和页面一样，全部走这个账号的代理。在 Windows 上的 Chrome 159 和 Edge 159 里看到的有：

| 浏览器 | 访问 | 用途 |
|---|---|---|
| Chrome | `clients2.google.com` | 对时 |
| | `www.google.com`、`accounts.google.com` | 搜索、当前登录的是谁 |
| | `www.gstatic.com`、`update.googleapis.com`、`optimizationguide-pa.googleapis.com`、`content-autofill.googleapis.com` | 密钥、组件更新、模型、表单 |
| Edge | `edge.microsoft.com` | 对时、设置、拦截名单 |
| | `www.bing.com`、`nav-edge.smartscreen.microsoft.com` | 搜索和购物、网址是否危险 |
| Waymark 自己的窗口 | 没有 | |

Chrome 和 Edge 的更新程序是 Windows 单独启动的，不属于任何账号。

**Waymark 替账号查的东西**也走它的代理：查出口在哪里用 `www.cloudflare.com`、`ipinfo.io`、`get.geojs.io`、`ipapi.co` 和 `myip.ipip.net`，查域名由谁解析用 `edns.ip-api.com`（`network.checkEgress`、`network.checkDns`）。

**Waymark 为自己联网**时不属于任何账号，走这台电脑自己的网络：有没有新版本、助手用的模型、你设的 webhook、同步用的存储、代理池的订阅和公共列表以及它们的域名服务器和内核。你挂载的程序和脚本想连哪里就连哪里。

## 要用户名的代理

写成 `http://用户名:密码@host:port`、`https://...` 或 `socks5://...`。用这类代理的每个 profile 都有一座自己的本地代理桥，也就是 `127.0.0.1` 上的一个端口。不管哪种引擎，它的标签和 Waymark 替它发的请求都从这里走，由代理桥用这个 profile 的用户名和密码去登录代理。所以几个 profile 可以向同一个网关租出口，主机和端口相同，只有用户名不同，各自仍然走自己的出口。代理桥支持 `Basic` 认证，SOCKS5 则支持用户名加密码。代理不接受时，请求以 `407` 失败，不会改走直连。SOCKS4 没有密码，这样的配置在启动时就会被拒绝。

用户名和密码在下次启动时加密（[密钥存储](secret-store.zh-CN.md)），设置文件里只留引用。密码不会出现在 ledger、应用日志、`profiles`、`tabs`、`status` 或任何报错信息里，这些地方一律显示成 `http://用户名:***@host:port`。

## 代理出问题时

因为代理导致加载失败时（`ERR_PROXY_CONNECTION_FAILED`、`ERR_TUNNEL_CONNECTION_FAILED`、`ERR_SOCKS_CONNECTION_FAILED` 等），还是和以前一样以 `NAVIGATION_FAILED` 失败。报错里另外带有：
- `profile`；
- `proxy`：代理地址，不含密码；
- `via`：是哪项设置选的这个代理，取值为 `profile proxy`、`proxy.rules[N]` 或 `proxy.default`；
- `hint`：说明出问题的是代理，网站本身不一定有问题。

连接被重置、超时，或返回 `502`、`503`、`504` 时，Waymark 会看看是不是代理的缘故。如果网站的地址是私有或特殊用途地址（`10.0.0.0/8`、`192.168.0.0/16`、`100.64.0.0/10`、`198.18.0.0/15` 等），而且这台电脑能直接连上，报错会写明：`directAddress` 是这个地址，`example` 是把网站加进名单的那条调用。做这个检查时：

- 只有浏览器本来就在本机解析名字的 profile，Waymark 才去解析。用自己代理的 profile 不让本机解析器知道它访问哪些网站，这时回复只会说明 `intranet`、`git.corp` 这类名字属于内网；
- 只向私有地址建立连接，不发送任何内容；
- 不会改用直连打开网页。要不要让网站看到这台电脑的 IP，由你决定。

## 规则和系统代理

规则列表会编译成一个 PAC 脚本。PAC 脚本没法表达“走系统代理”，所以当规则的兜底是 `system`（没写 `proxy.default`）时，桌面版会在启动时问一次系统代理会怎么回答（比如 `PROXY 127.0.0.1:7980`），之后所有没命中规则的地址都按这个回答走。如果 Waymark 运行期间系统代理变了（比如把 Clash 关了），要重启 Waymark，或者明确写上 `proxy.default`。如果系统代理本身是按地址给出不同回答的 PAC，这里只会取它对 `https://www.example.com/` 的那个回答。既没有规则也没有 `proxy.default` 时，和以前一样实时跟随系统代理。

## Chrome 驱动

Chrome 驱动下（由 Playwright 启动 Chrome），代理按 profile 以 Chrome 启动参数的形式传入（`--proxy-server`、`--proxy-pac-url`、`--no-proxy-server`）。要用户名的代理在这里也由 profile 自己的代理桥去登录。有一个限制：规则的兜底是系统代理时，必须写明 `proxy.default`。

Waymark 在这条路上自己发的请求走 Node 的网络，不经过任何代理；设置里应该走代理的地址，会以 `USAGE` 拒绝，不会改成直连去取。
