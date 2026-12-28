# 托管节点池：内核、故障与节点域名解析

[English](managed-pool.md)

本文说明托管节点池（`network.subscriptions` 与 `profiles.<name>.proxy: "pool:..."`，见 [proxy.zh-CN.md](proxy.zh-CN.md)）从哪里取得代理内核、内核没有运行时如何判断原因，以及如何为需要专用解析器的节点域名指定解析器。

代理池走哪条路到节点、怎么定规则和每天的上限、脚本怎么从账号的出口下载：见 [network-rules.zh-CN.md](network-rules.zh-CN.md)。

## 节点池状态

运行 `waymark profiles`。使用节点池的配置文件都会显示一项 `pool`：

```json
{
  "state": "failed",
  "failure": {
    "stage": "spawn", "cause": "policy", "code": "UNKNOWN", "evidence": "event-log", "permanent": true,
    "hint": "An OS code-integrity policy blocked the core. See docs/managed-pool.md#windows-code-integrity; Waymark does not bypass it.",
    "since": "2026-12-14T04:41:31.000Z", "attempts": 1, "nextAttempt": "2026-12-14T04:56:31.000Z"
  },
  "resolvers": { "hosts": 0, "conflicts": [], "uncovered": [{ "subscription": 1, "hosts": 37 }] }
}
```

`state` 有三种取值：`running`（运行中）、`failed`（失败）、`idle`（尚未启动）。状态里不会出现 URL、节点主机名、文件路径、启动参数或错误原文。只有 `resolvers.suggested`（见[下文](#节点域名解析器)）会写出域名和解析器。审计记录写入同样的字段：

| 事件 | 何时记录 |
|---|---|
| `network.kernel_unavailable` | 内核没有运行。同一种故障只记录一次，重试不重复记录。 |
| `network.reconcile_failed` | 内核仍在运行，但刷新失败。 |
| `network.resolver_required` | 订阅自带的 DNS 设置把节点域名交给某个解析器处理，而这个解析器没有获得批准（`subscription`、`hosts`）。 |
| `network.resolver_conflict` | 多个订阅对同一个节点域名的解析方式不一致（`subscriptions`、`hosts`）。 |

### 阶段与原因

| `stage` | 含义 | 常见 `cause` |
|---|---|---|
| `install` | 没有取得与固定 SHA-256 一致的压缩包。`origins` 列出每个来源的结果，例如 `source-1:transport,github:integrity`。 | `transport`、`integrity`、`size`、`deadline`、`missing`、`archive`、`unsupported` |
| `verify` | 已批准的可执行文件不存在，或 SHA-256 与配置的不一致。 | `missing`、`integrity` |
| `spawn` | 操作系统拒绝启动进程。 | `policy`、`denied`（`EPERM`/`EACCES`）、`missing`（`ENOENT`）、`unknown` |
| `exit` | 进程已启动，但在控制接口应答之前退出（`exitCode`；Windows NTSTATUS 以 `code` 显示，如 `0xC0000428`）。 | `policy`、`exited` |
| `ready` | 进程一直在运行，但控制接口 10 秒内没有应答。 | `timeout` |
| `nodes` | 没有可用的订阅节点。 | `unavailable` |

只有在有证据时，原因才会标为 `cause: "policy"`。证据有两种：一是只有代码完整性拦截才会产生的退出状态（`evidence: "exit-status"`）；二是启动之后 Code Integrity 日志里出现了指名这个文件的事件（`evidence: "event-log"`）。Waymark 用 `wevtutil qe` 读取 `Microsoft-Windows-CodeIntegrity/Operational` 日志中的 3033、3077 事件，只读，不做任何修改。没有证据时，原因标为 `denied` 或 `unknown`。有些拒绝（例如映像哈希不符），Node 只能报告为 `UNKNOWN`。如果当前账户无权读取该日志，原因同样标为 `unknown`。这时可以请管理员在事件查看器中查看（应用程序和服务日志 > Microsoft > Windows > CodeIntegrity > Operational）。

### 重试

对暂时性故障（传输失败、超过总时限、提前退出、等待应答超时、原因不明），Waymark 先等 5 秒再重试，之后每次等待时间加倍，最长 5 分钟。对永久性故障（策略拦截、拒绝启动、文件缺失、哈希不符），Waymark 等 15 分钟再重试，在此之前打开页面不会触发重试。重启 Waymark 会立即重试。内核没有运行时，该配置文件的本机端口拒绝连接，绝不会退回直连。

### 服务模式下更新

更新时可以不关外部 Chromium 浏览器，交给新进程接管。新进程先重新占用原来的回环端口，
节点池账号还须仍在原来的节点上。端口被占用、规则改过或节点已不可用时，这个账号的浏览器重启。
带口令的代理按本机设置重新建立，交接文件里没有代理地址和口令。脚本的代理租约随旧进程结束。

## Windows 代码完整性

在启用了 App Control for Business（WDAC）或智能应用控制（Smart App Control）的电脑上，Windows 可能拒绝运行固定版本的上游内核：上游发布的文件没有 Authenticode 签名（`NotSigned`）。这时 Code Integrity 日志会出现针对 `mihomo.exe` 的 3033 事件（未满足签名级别要求）和 3077 事件，节点池显示 `cause: "policy"`。压缩包与固定哈希一致并不矛盾：哈希只保证下载的内容没有被篡改，能否运行由签名策略决定。

Waymark 不会关闭、绕过或规避这些保护，也不会改走别的线路来规避失败。补救需要管理员处理：

1. **组织管理的 App Control（WDAC）**：请策略负责人按组织的变更流程只放行这一个文件。通常的做法是添加补充策略，用哈希规则放行这个文件；或者用路径规则放行一个只有管理员能写入的文件夹（例如 `C:\Program Files\Waymark Core\`）。ConfigCI 模块的 `New-CIPolicyRule`、`New-CIPolicy`、`Set-CIPolicyIdInfo -SupplementsBasePolicyID`、`ConvertFrom-CIPolicy` 可以生成这类策略，再按组织部署 App Control 策略的方式下发。
2. **智能应用控制**：它不支持按应用设置例外，Waymark 也不建议关闭它。可以换用信任链认可的内核文件（由策略信任的证书签名），或者沿用一个已获放行的代理客户端，并给配置文件设置固定的 `proxy` 指向它（见 [proxy.zh-CN.md](proxy.zh-CN.md)）。
3. **让 Waymark 使用已批准的文件**：在 `network.core.binary`（见下文）里填写该文件的路径和 SHA-256（可用 `Get-FileHash -Algorithm SHA256 <路径>` 查看）。Waymark 在原位置直接运行它，不复制到数据目录，所以路径规则或哈希规则依然有效。每次启动前 Waymark 都会核对哈希，文件被替换后不会启动。
4. 等到下一次重试时间（`nextAttempt`），或者重启 Waymark，然后确认 `pool.state` 为 `running`。

**关于签名发行版的评估**：Waymark 可以用自己的证书给上游内核重新签名，但这需要代码签名证书，还需要一种可复现的方法证明签名后的文件就是固定版本的上游构建；即便如此，各组织的 App Control 策略仍要信任这张证书。Waymark 目前没有提供签名版内核。自有签名体系的组织可以自行签名，再把签名后文件的哈希填进 `network.core.binary`。

## 测试节点

`waymark network test` 在标准错误流显示进度，完成后输出列表。加 `--no-wait` 立即返回任务。

`waymark call network action=test` 立即返回任务。用 `action=status` 查看
`job.id`、`state`、`done`、`total` 和 `finishedAt`。只有 `complete` 表示结果完整。
遇到 `failed` 或 `interrupted` 可重试。相同请求共用正在运行的任务，内存只保留最近一次。
测试期间 `alive` 包含上次可用的节点。`action=nodes alive=true` 中，`fresh` 是本次结果，
`previous` 是旧结果；不筛选时还能看到未测过的 `pending`。测速和出口探测共用并发额度，
从两个并发开始，随线路表现增长，最多达到用户设定的上限。定期复测已知可用的节点；对照超时或明显变慢才减半，
恢复后逐次加一。失效的候选节点不影响并发。可用 `action=settings testConcurrency=4` 调整上限。

## 内核来源

默认情况下，Waymark 在首次使用节点池时从 GitHub 下载固定版本的发布文件。管理员可以在本地设置文件中配置其他来源：

```json
{
  "network": {
    "core": {
      "archive": "D:\\offline\\mihomo-windows-amd64-compatible-v1.19.34.zip",
      "sources": ["https://mirror.corp.example/mihomo/{version}/{file}"],
      "github": true,
      "timeoutSeconds": 300
    }
  }
}
```

| 键 | 含义 |
|---|---|
| `network.core.archive` | 离线压缩包的绝对路径，最先尝试。 |
| `network.core.sources` | 最多 4 个 HTTPS 地址，在离线压缩包之后按顺序尝试。`{file}`、`{version}` 会替换为发布文件名和固定版本号。不接受地址中带用户名、密码或片段（`#`）。查询参数里的令牌会保留，状态和日志只显示 `source-N`。 |
| `network.core.github` | 默认为 `true`，最后尝试 GitHub 发布地址。设为 `false` 后，Waymark 只访问你列出的来源。 |
| `network.core.timeoutSeconds` | 所有来源共用的总时限（10–1800 秒，默认 300）。某个来源 30 秒内没有传来任何数据，就放弃它，改试下一个。 |
| `network.core.binary` | `{ "path": "<绝对路径>", "sha256": "<64 位十六进制>" }`：运维人员批准的可执行文件，在原位置直接运行。不能与 `archive`、`sources`、`github` 同时设置。 |

无论是下载的还是离线的压缩包，都必须与本版本、本平台内置的 SHA-256 一致才会解压。某个来源给出错误的文件时，Waymark 跳过它，继续尝试下一个来源。`integrity`（内容不符）和 `transport`（传输失败）分开报告。除了 `github` 为 `true` 时的 GitHub 默认地址，Waymark 不会访问你没有配置的地址。关闭 Waymark 会取消正在进行的下载，后面的来源也不再尝试。校验通过的内核缓存在 `APP/data/network/v1.19.34/`，以后启动直接使用，不再下载。

## 节点域名解析器

有些服务商的节点域名只能通过服务商自己的解析器解析，这类订阅的 Clash 配置会带有 `dns.nameserver-policy`、`dns.proxy-server-nameserver` 或 `hosts`。Waymark 只导入订阅里的 `proxies` 列表，从不导入订阅的 DNS、hosts、规则或控制接口设置。当这些设置涉及节点域名时，Waymark 记录 `network.resolver_required`，并在 `pool.resolvers.uncovered` 中显示受影响的域名数量。

这类节点的健康检查失败时，`pool.resolvers.suggested`（`waymark profiles` 里也有）给出应批准的 `network.resolvers` 条目，让它们按订阅自己的方式解析：`subscription`、`suffixes`、`servers`、`bootstrap`，以及失败的域名数 `hosts`。Waymark 不会自动应用：先确认你信任这些解析器，再复制条目并重启。`withheld` 是没有显示的解析器数量，原因是 `network.resolvers` 不接受它的写法（`system`、`dhcp://`、`#代理` 后缀），或它的 HTTPS 路径可能是个人令牌；这些请到订阅里查看。

要让这些域名能够解析，请为相应的订阅和域名后缀批准一个解析器：

```json
{
  "network": {
    "subscriptions": ["https://provider.example/sub?token=YOUR_TOKEN"],
    "resolvers": [
      {
        "subscription": 1,
        "suffixes": ["edge.provider.example"],
        "servers": ["https://dns.provider.example/dns-query", "udp://203.0.113.53"],
        "bootstrap": ["203.0.113.53"]
      }
    ]
  }
}
```

| 键 | 含义 |
|---|---|
| `subscription` | 该订阅在 `network.subscriptions` 中的位置（从 1 开始）。只对这个订阅的节点生效。 |
| `suffixes` | 1–16 个至少两级、不含通配符的域名。节点域名等于后缀或是它的下级域名时匹配。同一订阅的后缀不能相互重叠。 |
| `servers` | 1–4 个解析器：`udp://主机[:端口]`、`tcp://主机[:端口]`、`tls://主机[:端口]`、`https://主机[:端口]/路径`。主机可以是 IP 或域名。只写 IP 等同于 `udp://IP`。不接受用户信息、查询参数或片段，因此解析请求不会被导向某个代理。 |
| `bootstrap` | 最多 4 个 IP，用来解析解析器自身的域名。解析器用域名表示时必须填写。 |

只有当至少一条批准规则实际生效，或者代理池里有[公开列表](proxy.zh-CN.md#谁都能读的公开列表)的节点时，Waymark 才会在内核配置中加入 DNS 部分。DNS 部分只列出被批准订阅的具体节点域名（不是整个后缀）及其批准的解析器；其他所有域名仍用 `system`（系统解析）。引导解析器只用批准的 IP 和以 IP 表示的解析器，内核不会退回到它内置的公共解析器。其他订阅和其他查询的解析方式保持不变。每次刷新订阅都会重新应用这些规则。缓存的节点列表（`nodes.enc`，[已加密](secret-store.zh-CN.md)）为每个节点保存其订阅的哈希，而不是订阅 URL，因此服务商离线时重启，规则依然有效。

如果两个订阅包含同一个节点域名，而解析方式不同（解析器不同，或一个订阅有批准规则、另一个没有），就构成冲突。Waymark 不会替任何一方决定：该域名不加入 DNS 策略，同时记录 `network.resolver_conflict`（含涉及订阅的序号），并在 `pool.resolvers.conflicts` 中列出。给两个订阅配置相同的规则即可消除冲突。

代理池里有公开节点时，DNS 部分还带一条过滤：解析结果如果是这台电脑或内网的地址，就当作域名不存在，这样谁写的列表都不能让内核连到那里。你自己节点的域名不受影响。

这些解析器只用来找到节点。profile 访问的网站域名不在本机解析：浏览器交给内核，内核交给节点，由出口解析。`profiles` 里的 `egress.dns` 显示实际在哪里解析（见 [profiles.zh-CN.md](profiles.zh-CN.md#列表里显示什么)）。

### 限制

- 解析需求只从新拉取的 Clash YAML 订阅中检测。分享链接格式的订阅不含 DNS 设置；离线重启后不会重新计算这些数量。
- 域名模式按 mihomo 的语法判断（`+.x`、`.x`、`*.x`、完全匹配）；`geosite:`、`rule-set:` 不参与判断。
- 所有生效规则的 bootstrap IP 合并使用，可以解析任何一个已批准解析器的域名。
- 你自己的 WireGuard 节点会让内核在本机解析网站域名。代理池里有公开节点时，内网网站在这种节点上要直接用数字地址打开。
- 节点域名能解析、TCP 握手成功，只能说明节点可达，不代表代理会话可用；实际使用哪个节点仍由健康检查决定。
