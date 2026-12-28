# 网络规则：代理从哪条路离开这台电脑

[English](network-rules.md)

Waymark 的代理池要先连到节点。**路**是指怎么到达节点：和别的软件走同一条路、绕开这台电脑的 VPN、走某一块网卡，或者先经过另一个代理。规则决定走哪条路，不会换掉账号用的节点，也只管 Waymark 自己：不改这台电脑的路由、DNS 和系统代理，不影响别的软件。

## 在控制台里

打开**账号 > 网络规则**。

1. 第一张卡片告诉你：电脑有没有开 VPN，代理池是不是从它走，今天每条路用了多少流量。
2. **怎么走**有四种现成的选择，点一下就生效。“跟随这台电脑”和 0.40 以前一样。“不用我的 VPN”会绕开它，只有经过 VPN 才连得上的节点就用不了。“省着用 VPN”先直接出去，连不上时网页才改从 VPN 走，脚本下载从不走 VPN。“先经过一个代理”把所有流量送进你指定的端口，比如你的 VPN 软件在这台电脑上开的那个。
3. **规则**从上往下看，第一条符合的算数：什么流量、走哪条路、不通怎么办、每天最多用多少。规则可以关掉、移动、删除。每次改完都能**撤销**。
4. **试一个网址**会说明它用哪条规则、从哪里出去，不会真的打开。**检查每条路通不通**会逐条测试。

规则管的是走代理池的账号。不想用节点的账号，可以把出口选成**直连，按网络规则走**：用这台电脑自己的线路，同时遵守规则。**直连**和**跟随系统代理**不受规则影响。

## 用程序设置规则

没有订阅也能使用规则：`waymark call network action=assign profile=reader node=none`。
这会为档案分配 `pool:none`，经托管入口使用本机线路；有首跳时，首跳就是出口。
共用本机线路不占节点名额。`node=direct` 或 `node=system` 则退出节点池，不走池内规则。

`waymark network rules get` 返回规则、首跳、默认路径和四个预设。
`waymark network rules test --file policy.json` 只测候选路径，不保存；不带 `--file` 就检查正在用的规则。将 test 改成 set 即可整体替换。
`waymark network rules explain --profile reader --purpose download --target https://files.example/a`
只解释匹配，不发送请求。MCP 和 POST /api/network 使用 `action: "rules"` 及 `op: "get" | "test" | "set" | "explain"`。

```json
{
  "underlay": "direct",
  "hops": {"first": {"type": "http", "port": 8080}},
  "rules": [
    {"when": {"purpose": "download"}, "underlay": "direct"},
    {"when": {"kind": "anonymous"}, "underlay": "via:first", "fallback": ["direct"],
     "limit": {"bytesPerDay": 2000000000, "then": "next"}}
  ]
}
```

按顺序采用首条启用且匹配的规则。条件可选 profile、kind（account 或 anonymous）、purpose
（browser 或下载租约 download）、virtual（布尔值）和 domainSuffix（一个域名或列表）。
浏览器流量按整条隧道判断，不区分 TLS 内的请求。路径可选 direct、system、interface:网卡、
via:首跳或 block。首跳引用本机 HTTP/SOCKS5 端口或自有节点名。回退先检查同一节点的可达性，
不重发已交付的请求。未匹配时采用档案覆盖或默认值。用 `{"rules":[],"hops":{},"underlay":"system"}` 清空。

每日限额按条件和首选路径累计，改名和移动不清零。超额后 stop 停止，next 让新连接走下一条路。
传输在超额的数据块到达时中止，已收到的字节可能略超。每秒和退出时落盘。
默认保留 30 天，可设置 `network.trafficDays`，用 `waymark network status --days 7` 查看。
按界面时区或系统时区换日，跨过午夜的一块数据只算在一天里。探测、DNS、列表、直连域名和池外流量不计入。

流量记录存不下时，网络规则页面和 status 的 `meterError` 会说明。流量照走，上限按内存里的数执行，能存时再存。
启动时读不出来的记录原样留着，只知道启动以后的流量。修好或移走 `road-usage.json` 再重启即可。

## 没有规则时走哪条路

`waymark call network action=settings underlay=direct` 将节点连接绑定到有 IPv4 默认路由的物理网卡。
默认值 `system` 跟随主机路由，可能经过 VPN。`interface:名称` 指定网卡。加 `profile=reader`
单独设置一个档案，传 JSON 的 null 清除覆盖。对应设置为 `network.underlay` 和
`network.profileUnderlays`。status 显示承载网卡及各档案的路径。虚拟网卡不一定收费；
检测依据是大范围 IPv4 路由，具体目的地可能不同。节点池每轮健康检查重新检测网卡。
指定网卡不可用时关闭路径。切换路径会断开旧连接、重新测量；账号等待原节点。
test 和 nodes 加 profile 可指定测速路径。仅绑定到节点的连接，不改变列表获取、系统 DNS 或其他应用。
Windows 上绑定网卡后，可能无法访问监听在本机局域网地址的节点。

## 让脚本从某个账号的出口下载

`waymark network proxy --profile reader` 只输出本机代理地址，供同机客户端设置 HTTP 和 HTTPS 代理。
用 `--anonymous` 选择已有的匿名节点池档案。地址内含临时口令，请勿转发。默认空闲一小时失效
（可用 `--ttl-seconds` 修改），也可主动撤销。JSON 输出或 MCP 的
`network {action:"proxy",profile:"reader"}` 返回租约编号。用 `waymark network revoke 租约编号` 撤销。
服务关闭时租约结束。租约不共享浏览器、Cookie 或控制器口令，也不调度脚本的访问频率。
status 统计 HTTP 正文及 CONNECT 隧道字节，不含 HTTP 头，不等于运营商账单。

脚本和浏览器的流量经过节点池自己的入口，入口这样处理：

- 隧道任一端停止写入后仍可读取另一端的回复。连接重置或换路时，隧道两端都会关闭。
- 每条 HTTP 消息的请求头或响应头默认可用 64 KiB，运行时默认值更大则沿用后者。
  可设置 `network.ingressHeaderBytes` 并重启，两个方向一起调整。
- 分块传输保留收发双方需要的尾部字段。尾部字段和分块标记不计入流量。
- 收到 `Expect: 100-continue` 后，等上游同意才通知客户端上传正文。
- WebSocket 可以用 CONNECT，也可以用 HTTP 或 WS 地址加 Upgrade。协议切换后的字节都计入流量，包括帧头。
- 等 CONNECT 或 Upgrade 的答复，和等请求头一样久。可设置 `network.ingressHandshakeMs` 并重启，0 表示一直等。
  已经建立的隧道再空闲也不会被断开。

## 几个账号共用一个出口

status 按实测出口归组。即使到首次使用才选出节点，新档案也不能占用已满的出口；
`EXIT_IN_USE` 标明冲突组。默认每个出口一个档案。通过 network settings 提高上限时，
同时传入 `maxProfilesPerExit` 和用途 `sharingPurpose`。升级保留已有分配。
调低上限不会断开已获准使用出口的档案。自动故障切换、访客休息后回到原选择时，
仍保留原资格。改选出口需要重新检查。曾被拒绝的分配在重启后仍须通过检查。
共用出口不增加站点额度。访客受阻不暂停登录账号。
