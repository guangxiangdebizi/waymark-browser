# 发到手机或群聊

[English](notifications.md)

人不在电脑前时，Waymark 可以在需要你的时候发一条消息。没有添加地址之前，什么都不发。

**设置 → 需要我时 → 发到手机或群聊 → 添加**：粘贴机器人或 Webhook 的地址。Waymark 按地址认出是哪家服务，并马上发一条测试。

| 服务 | 地址从哪里来 | 签名密钥 |
|---|---|---|
| 飞书 / Lark、钉钉 | 群设置 → 机器人 → 自定义机器人 | 机器人开了“加签”才填 |
| 企业微信 | 群 → 消息推送（群机器人） | – |
| Slack、Discord | 频道的 Incoming Webhook | – |
| Bark（iPhone） | App 里的推送地址 | – |
| 其他服务器 | 你自己接收 JSON `POST` 的服务 | 可选 |

机器人如果要求“自定义关键词”，填 `Waymark`：每条消息都以它开头。

## 发什么，什么时候发

| 事件 | 默认 | 什么算同一件事 |
|---|---|---|
| `human_help`：AI 停下来等你登录、验证或确认 | 开 | 同一网站、同一账号；一小时后还在要，再提醒一次 |
| `schedule_failed`：定时任务没有成功 | 开 | 同一个任务，直到它再次成功；24 小时后再提醒一次 |
| `circuit_open`：网络出口或某个账号的自动化被暂停 | 开 | 同一个出口或账号，直到恢复 |
| `interrupted`：Waymark 意外退出，或电脑重启后有定时任务错过了时间（[重启之后](service.zh-CN.md)） | 是 | 每次一条 |
| `schedule_done`：定时任务成功 | 关 | 每次都发 |
| `strategy_found`：[现成的采集](strategies.zh-CN.md)有发现，并且表单里打开了“有发现就发消息给我” | 看表单 | 每次有发现发一条 |

一条消息发出后 30 秒内的其他事合成下一条。期间重复了多少次会写在提醒里。这些只记在内存里：重启后，还没解决的事可能再说一次。

消息里只有任务名、账号、网站域名、原因类别（定时任务还有网站返回的状态或浏览器的错误代码）和一个指向这台电脑的链接。不含页面文字、完整网址、代理地址，也不含 AI 写的理由（它可能引用了页面内容）。唯一的例外是采集按你的要求发来的发现：标题、价格或者改动的那句话，各带链接。链接在运行 Waymark 的电脑上打开；在别处打开需要你自己有办法连到这台电脑。

## 能发到哪里

- 只支持 `https`，不会发到这台电脑、内网或云主机的元数据服务。域名只解析一次，连接的就是检查过的地址。不跟随跳转。
- 自己内网里的服务器，勾上 **这是我自己电脑或内网里的服务器**（`allowPrivateHosts`），这时也能用 `http`。
- 机器人地址等于密码，谁拿到都能往群里发消息。地址和签名密钥都[加密保存](secret-store.zh-CN.md)，API 的回答和账本里都看不到。
- 只有人能添加地址，AI 没有这样的工具。

聊天服务拒收时经常也返回 200。Waymark 会读返回内容并显示原因。确定没送到的，5 秒和 1 分钟后各重试一次；可能已经送到的不重发。每条消息都记在账本里（`notification.sent` 或 `notification.failed`）。发消息不会拖慢任务、定时任务或求助。

删除或替换渠道会取消排队中的发送和重试。关闭程序也会停止重试。已经发出的请求无法撤回。

## 设置文件和 API

```json
{ "notifications": {
    "channels": [{ "name": "运维", "url": "https://oapi.dingtalk.com/robot/send?access_token=…", "secret": "SEC…" }],
    "events": ["human_help", "schedule_failed", "circuit_open"] } }
```

只有自定义服务器地址时才需要指定 `type`（`feishu`、`dingtalk`、`wecom`、`slack`、`discord`、`bark`、`generic`）。最多设十个渠道。

- `GET /api/notifications` 返回渠道（不含地址）、上次发送结果和事件类型。
- `POST /api/notifications` 接受 `{action: "add", url, name?, type?, secret?, allowPrivateHosts?}`、`{action: "remove", name}` 或 `{action: "events", events}`。
- `POST /api/notifications/test` 接受 `{channel}`。传 `{}` 会测试桌面通知和全部渠道。结果为 `{ok, desktop, channels: [{name, ok, status, code, error}]}`。

## 自己的服务器

`generic` 用 POST 发送 JSON：

```json
{ "source": "waymark", "title": "Waymark：定时任务未成功", "text": "…",
  "events": [{ "event": "schedule_failed", "at": "2026-12-24T01:00:00.000Z", "task": "比价", "profile": "shop", "site": "shop.example", "reason": "…", "link": "http://127.0.0.1:9510/home#/schedules", "repeated": 3 }] }
```

设置密钥后，`X-Waymark-Signature` 由 `sha256=` 和 `<X-Waymark-Timestamp>.<body>` 的十六进制 HMAC-SHA256 签名组成。

接入其他服务时，可为 `notifier` 插槽编写[插件](plugins.md#notifier-provider)。
