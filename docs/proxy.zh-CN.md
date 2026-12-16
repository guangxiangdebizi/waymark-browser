# 代理分流

[English](proxy.md)

默认情况下 Waymark 跟随系统代理，和以前一样。配置了代理规则后，它按地址逐个决定怎么走：境内站点和内网直连，境外站点走本地代理，两类页面可以在同一个窗口里同时打开（issue #23）。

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

主机模式：`example.com` 只匹配这一个主机；`*.example.com` 匹配 `example.com` 本身和它的所有子域名；其他位置的 `*` 和 `?` 是通配符（如 `cdn?.example.com`）；单独一个 `*` 匹配所有主机。只写主机名，不要带协议、端口或路径。

### 一个地址走哪个代理

1. 本机回环地址（`localhost`、`127.*`、`::1`，也就是 Waymark 自己的页面）永远直连。
2. 标签所在 profile 配了 `proxy`，就走它。
3. 否则走第一条命中的规则。
4. 否则走 `proxy.default`。
5. 否则走系统代理。

为什么没有“给单个标签设代理”的参数：Chromium 的代理是按浏览器 session 设置的，不能按标签设，而标签的 cookie 也存在 session 里。要给一个标签单独配代理，就得给它单独建一个 session，它的 cookie 也就和所在 profile 分开了，而 profile 本来就是干这个的。所以代理挂在 profile 上；一个任务里要访问走不同线路的站点，用按主机名的规则就够了。想让每个账号各用一个出口，就给每个账号建一个 profile，各配自己的 `proxy`。

## 哪些请求走代理

标签和它所在 profile 发出的一切请求：页面加载、页面自己发的请求、WebSocket、`download`，还有 `auth_status` 的探测请求。探测和标签用的是同一个浏览器 session，代理、cookie、TLS 都一样。走代理时 WebRTC 只能走代理那条路。本机回环地址始终直连。

## 要用户名的代理

写成 `http://用户名:密码@host:port`（或 `https://...`）。代理要求认证时，Waymark 按主机和端口找到对应的用户名密码，自己应答，标签和 Waymark 自己发的请求都一样。同一个代理连续拒绝应答时，30 秒内不再重试，所以密码写错会让请求直接失败，不会无限循环。Chromium 不支持给 SOCKS 代理提供用户名密码，这样的配置在启动时就会被拒绝。

密码以明文存在设置文件里。它不会出现在 ledger、应用日志、`profiles`、`tabs`、`status` 或任何报错信息里，这些地方一律显示成 `http://用户名:***@host:port`。

在这类代理后面，Waymark 自己发出的不带 cookie 的请求（比如 `auth_status` 不带 cookie 的那次对比请求），会经过这个 profile session 的一个不存 cookie 的副本：这样既能应答代理认证，又不会把 profile 的 cookie 带出去。这类请求也不带 `Referer` 头，因为代理要求认证之后，Chromium 拒绝重发手动设置了 Referer 的请求。

## 代理出问题时

因为代理导致加载失败时（`ERR_PROXY_CONNECTION_FAILED`、`ERR_TUNNEL_CONNECTION_FAILED`、`ERR_SOCKS_CONNECTION_FAILED` 等），还是和以前一样以 `NAVIGATION_FAILED` 失败。报错里另外带有：
- `profile`；
- `proxy`：代理地址，不含密码；
- `via`：是哪项设置选的这个代理，取值为 `profile proxy`、`proxy.rules[N]` 或 `proxy.default`；
- `hint`：说明出问题的是代理，网站本身不一定有问题。

## 规则和系统代理

规则列表会编译成一个 PAC 脚本。PAC 脚本没法表达“走系统代理”，所以当规则的兜底是 `system`（没写 `proxy.default`）时，桌面版会在启动时问一次系统代理会怎么回答（比如 `PROXY 127.0.0.1:7980`），之后所有没命中规则的地址都按这个回答走。如果 Waymark 运行期间系统代理变了（比如把 Clash 关了），要重启 Waymark，或者明确写上 `proxy.default`。如果系统代理本身是按地址给出不同回答的 PAC，这里只会取它对 `https://www.example.com/` 的那个回答。既没有规则也没有 `proxy.default` 时，和以前一样实时跟随系统代理。

## Chrome 驱动

Chrome 驱动下（由 Playwright 启动 Chrome），代理按 profile 以 Chrome 启动参数的形式传入（`--proxy-server`、`--proxy-pac-url`、`--no-proxy-server`）。这条路有两个限制：
- 规则的兜底是系统代理时，必须写明 `proxy.default`；
- 要用户名的代理会被拒绝。原因是 Chrome 只能靠 Playwright 的 `httpCredentials` 应答认证，而它会把凭据交给每一个要认证的网站。

Waymark 在这条路上自己发的请求走 Node 的网络，不经过任何代理；设置里应该走代理的地址，会以 `USAGE` 拒绝，不会改成直连去取。
