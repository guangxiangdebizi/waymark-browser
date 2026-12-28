# 通道：Waymark 怎么够到要操作的东西

[English](channels.md)

**通道**是查看和操作某类东西的一条路。浏览器标签页是一条通道，叫 `browser.cdp`，目前 Waymark 只自带这一条。桌面窗口、手机、别处的电脑以后各是一条。

Waymark 里没有任何地方问“这是不是桌面”。通道自己说明能做什么、限制在哪，由一个函数拿它和这次调用的需要相比。

## 给 agent

`act`、`snapshot`、`screenshot` 在每条通道上都能用。标签页照旧用编号；其他东西在 `page` 的位置写地址：

```
<通道>:<类型>/<编号>          例如 desktop.native:window/12
```

`discover {"query": "channels"}`（或 `"通道"`）列出各通道：能做什么、现在能不能用、不能用是为什么、跑在什么上面、现在有哪些地址。完整工具表里没有 `discover`，用 `capabilities` 看有哪些通道。

没有通道能接的调用什么也不做，返回 `NO_CHANNEL`，`reason` 说明原因：

| `reason` | 含义 |
|---|---|
| `CHANNEL_UNKNOWN` | 没有叫这个名字的通道 |
| `TARGET_NOT_SERVED` | 它不管这类目标 |
| `NEED_NOT_SERVED` | 管这类目标，但做不了这件事：不能截图，或不能按键 |
| `WEB_CONTENT_BY_ACCESSIBILITY` | 它会绕过按下这一步，直接让网页控件动作。网页会看到一次前面没有按下的点击，真人的手做不出来 |
| `FOREGROUND_NEEDED` | 它得把窗口抢到前面，而这次调用不允许 |
| `DRY_RUN_UNSUPPORTED` | 它没法只说会做什么而不做。安全模式是“演练”时也一样 |
| `CHANNEL_UNAVAILABLE` | 现在不行。`state` 是通道自己的代码，如 `DESKTOP_LOCKED` |

针对网页文档的参数（`selector`、`expect`、`ifSnapshot` 等）在标签页以外会被拒绝，不会悄悄忽略。其余工具只用于标签页。

## 一次调用由谁来接

见 `src/channels/placement.ts`，都是纯函数：

1. 调用点名了通道，就用它或者拒绝，不会换成别的。
2. 没点名时，逐个比较目标类型、需要和上表的规则。只有做得到的通道才会被问当前状态。
3. 剩下的里面，优先选不动前台窗口的，其次选占用范围最小的（标签页、窗口、整个桌面、整台设备），再选不把数据发出本机的，最后选先登记的。

每次决定在账本里是一条 `channel.placed`：需要什么、选了谁、为什么（`named`、`best`、`only`）、别的为什么没选。同一次调用的每条记录在 `actor.channel` 里写着通道；没有这一项的就是在标签页里发生的。

**操作标签页没有额外开销。** 只有一条通道管标签页时没什么可选：不问状态、不比较、不多写记录。2026-12-25 用 `npx tsx scripts/bench-channels.ts` 实测：调用本身有没有通道层都是 0.13 微秒；需要选通道的调用，连同三条账本记录是 4.4 微秒。

标签页以外的调用，Waymark 会管这些：令牌权限（限定了账号的令牌只能到标签页，因为只有标签页才属于某个账号）、“暂停全部 AI”、中断、调用时限，以及账本，其中输入的文字只记长度。浏览器通道自己管这些（`supervises`）。工作流、定时任务和 `batch` 都在标签页里跑，不经过这一步选择。

## 写一条通道

[`examples/plugins/channel-memory.mjs`](../examples/plugins/channel-memory.mjs) 是一条完整的通道：两个只在内存里的窗口。把你的写进设置里的 `capabilities.plugins`，重启即可：

```json
{ "capabilities": { "plugins": [{ "module": "./examples/plugins/channel-memory.mjs" }] } }
```

类型在 `src/core/channel.ts`。通道有一份说明：

| 字段 | |
|---|---|
| `id` | 小写，带一个点，如 `desktop.native` |
| `kind` | `channel` |
| `version`、`description` | |
| `targets` | `page`、`window`、`app`、`device` |
| `perceive` | `dom`、`ax`（无障碍树）、`pixels` |
| `act` | `element`（直接让控件动作）、`pointer`、`keys`、`text`、`launch` |
| `background` | `yes`、`element-only`、`no`：别的窗口在前面时能不能工作 |
| `inputUnit` | 同一时间只能一个调用用的东西：`tab`、`window`、`desktop-session`、`device` |
| `needs` | 需要先具备什么，用文字写 |
| `dryRun` | 能不能只说动作会做什么 |
| `dataEgress` | `local-only` 或 `remote` |

以及下面的方法，说明里提到的才必须有：

- `state()`：`{ok: true}` 或 `{ok: false, code, reason}`。选通道之前会问，所以要答得快，而且不改动任何东西。
- `snapshot({target})`：`{text}`，每个控件一行，如 `[ref=e1] textbox "Note" empty`，和标签页一样。一个 ref 以后不会改指别的东西。
- `screenshot({target, input})`、`act({target, input, how, signal})`：`how` 是选通道时定下的做法。`signal` 中断时就停。出错时抛出带 `code` 的错误，用 Waymark 已有的代码，如 `STALE_REF`；不要猜旧 ref 指什么。
- `targets()`：现在打开着的，`[{kind, id, title}]`。

每条通道都要做到的事由 `tests/helpers/channelContract.ts` 检查。真实 Chrome 里的浏览器通道和内存里的通道通过同一套检查。

Waymark 自带的通道在 `src/browser/` 旁边有自己的目录，如 `desktop`，并在 `src/channels/builtin.ts` 里占一行。两个目录互不引用，由 `npm run lint:arch` 检查。
