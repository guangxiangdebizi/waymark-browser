# Messages to your phone or a group chat

[简体中文](notifications.zh-CN.md)

Waymark can send a message when something needs you while you are away from the computer. It is off until you add a place to send to.

**Settings → Asking me → Send to a phone or group chat → Add**: paste the address of a bot or webhook. Waymark recognizes the service by the address and sends a test at once.

| Service | Where the address comes from | Signing secret |
|---|---|---|
| Feishu / Lark, DingTalk | group settings → bots → custom bot | if the bot uses one |
| WeCom | group → message push (group bot) | – |
| Slack, Discord | incoming webhook of a channel | – |
| Bark (iPhone) | the push address in the app | – |
| Any other server | a server of yours that takes a JSON `POST` | optional |

If a bot takes only messages with a keyword, give it `Waymark`: every message begins with it.

## What is sent, and when

| Event | On | One message for |
|---|---|---|
| `human_help`: an AI is waiting for a sign-in, CAPTCHA or approval | yes | one site and account; a reminder after an hour if it is asked for again |
| `schedule_failed`: a run by the clock did not succeed | yes | one schedule, until it succeeds again; a reminder after 24 hours |
| `circuit_open`: a network exit or the automation of an account was paused | yes | one exit or account, until it works again |
| `interrupted`: Waymark ended unexpectedly, or the computer restarted and a schedule missed its time ([after a restart](service.md)) | yes | each time |
| `schedule_done`: a run by the clock succeeded | no | each run |
| `strategy_found`: a [ready-made strategy](strategies.md) found something, and **Tell me when there is something** is on in its form | as the form says | each finding |

What happens within 30 seconds of a message goes into one next message. How often something was repeated in the meantime is counted in the reminder. This is kept in memory: after a restart, a trouble that is still there may be reported once more.

A message holds the name of the task or schedule, the account, the host name of the site, the kind of trouble (for a schedule also the status the site answered with, or the browser's code) and a link to this computer. It never holds page text, a full address, a proxy address, or the reason an AI wrote, since that may quote a page. The one exception is what a strategy was told to send: titles, prices, or the sentence that changed, each with its link. The link opens where Waymark runs; from elsewhere it needs your own way to that computer.

## Where it can be sent

- `https` only, and never to this computer, the local network or a cloud's metadata service. The name is resolved once and the connection goes to exactly the addresses that were checked. Redirects are not followed.
- For a server of your own network, tick **This server is on my computer or network** (`allowPrivateHosts`). Then `http` works too.
- The address of a bot is a password: who has it can write to the chat. It and the signing secret are [sealed](secret-store.md), and are shown in no answer of the API and no entry of the ledger.
- Only a person can add an address. Agents have no tool for it.

A chat service often answers "200 OK" to a message it refused. Waymark reads the answer and shows the reason. A message that surely did not arrive is tried twice more, after 5 seconds and a minute; one that may have arrived is not sent again. Each message is in the ledger as `notification.sent` or `notification.failed`. Sending never holds up a task, a schedule or a request for help.

Removing or replacing a channel cancels its queued deliveries and retries. Shutdown also stops retries. A request already sent cannot be recalled.

## Settings file and API

```json
{ "notifications": {
    "channels": [{ "name": "Operations", "url": "https://oapi.dingtalk.com/robot/send?access_token=…", "secret": "SEC…" }],
    "events": ["human_help", "schedule_failed", "circuit_open"] } }
```

`type` (`feishu`, `dingtalk`, `wecom`, `slack`, `discord`, `bark`, `generic`) is needed only for a server with an address of its own. Ten channels at most.

- `GET /api/notifications`: channels without their addresses, how the last message went, and the events.
- `POST /api/notifications` with `{action: "add", url, name?, type?, secret?, allowPrivateHosts?}`, `{action: "remove", name}` or `{action: "events", events}`.
- `POST /api/notifications/test` with `{channel}`, or `{}` for the desktop notification and all channels: `{ok, desktop, channels: [{name, ok, status, code, error}]}`.

## A server of your own

`generic` posts JSON:

```json
{ "source": "waymark", "title": "Waymark: A schedule did not succeed", "text": "…",
  "events": [{ "event": "schedule_failed", "at": "2026-12-24T01:00:00.000Z", "task": "Prices", "profile": "shop", "site": "shop.example", "reason": "…", "link": "http://127.0.0.1:9510/home#/schedules", "repeated": 3 }] }
```

With a secret, `X-Waymark-Signature` is `sha256=` and the hex HMAC-SHA256 of `<X-Waymark-Timestamp>.<body>`.

For another service, fill the `notifier` slot with a [plugin](plugins.md#notifier-provider).
