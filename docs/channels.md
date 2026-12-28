# Channels: how Waymark reaches what an agent works on

[简体中文](channels.zh-CN.md)

A **channel** is a way to look at something and to work on it. The tabs of a browser are one channel, `browser.cdp`, and the only one Waymark comes with today. The windows of a desktop, a phone and a computer elsewhere are meant to be others.

Nothing in Waymark asks "is this the desktop?". A channel says itself what it can do and where its limits are, and one function compares that with what a call needs.

## For an agent

`act`, `snapshot` and `screenshot` work on every channel. A tab is named as always. Anything else has an address in the place of the tab id:

```
<channel>:<kind>/<id>          e.g. desktop.native:window/12
```

`discover {"query": "channels"}` lists the channels: what each can do, whether it can be used now and if not why, what it runs on, and the addresses that are open. With the full tool list, which has no `discover`, `capabilities` names them.

A call that no channel can serve does nothing and fails with `NO_CHANNEL`. `reason` says why:

| `reason` | Meaning |
|---|---|
| `CHANNEL_UNKNOWN` | No channel has the name that was given |
| `TARGET_NOT_SERVED` | It does not work on this kind of thing |
| `NEED_NOT_SERVED` | It works there, but not in this way: it takes no pictures, or presses no keys |
| `WEB_CONTENT_BY_ACCESSIBILITY` | It would tell a control of a web page what to do without pressing it. The page would see a click that no press came before, which no hand does |
| `FOREGROUND_NEEDED` | It would have to bring a window to the front, and the call must not |
| `DRY_RUN_UNSUPPORTED` | It cannot say what an action would do without doing it. Also in the safety mode "dry run" |
| `CHANNEL_UNAVAILABLE` | Not now. `state` has the code of the channel, such as `DESKTOP_LOCKED` |

Arguments that speak of a document (`selector`, `expect`, `ifSnapshot` and others) are refused outside tabs and not passed over in silence. The other tools are for tabs only.

## Which channel serves a call

`src/channels/placement.ts`, pure functions:

1. A channel that the call names is taken or refused. No other one is put in its place.
2. Otherwise every channel is compared with the kind of target, the need, and the rules in the table above. Only those that could do it are asked for their state.
3. Of what is left, the one comes first that leaves the front window alone, then the one that keeps the least busy for others (a tab, a window, the desktop, a device), then one that sends nothing off this machine, then the one registered first.

Every decision is an entry `channel.placed` in the ledger, with the need, the channel, why it was taken (`named`, `best`, `only`) and why others were not. Each entry of a call has the channel in `actor.channel`; without one it happened in a tab.

**A call on a tab costs nothing extra.** While one channel serves tabs there is nothing to decide: no state is asked, nothing is compared or written. Measured on 2026-12-25 with `npx tsx scripts/bench-channels.ts`: 0.13 µs for the call itself with and without the channel layer; a call that has to be placed, 4.4 µs with its three ledger entries.

What Waymark does around a call outside tabs: the rights of the token (one that is limited to some profiles gets no further than tabs, as only tabs have a profile), "Pause all AI", stopping, the time limit of the call, and the ledger, in which typed text is counted and not kept. The browser channel does all this itself (`supervises`). Workflows, schedules and `batch` run in tabs and do not pass through the placement.

## Writing a channel

[`examples/plugins/channel-memory.mjs`](../examples/plugins/channel-memory.mjs) is a whole one: two windows that exist in memory. Add yours to `capabilities.plugins` in the settings and restart:

```json
{ "capabilities": { "plugins": [{ "module": "./examples/plugins/channel-memory.mjs" }] } }
```

The types are in `src/core/channel.ts`. A channel has a manifest:

| Field | |
|---|---|
| `id` | Lower case with a dot, e.g. `desktop.native` |
| `kind` | `channel` |
| `version`, `description` | |
| `targets` | `page`, `window`, `app`, `device` |
| `perceive` | `dom`, `ax` (accessibility tree), `pixels` |
| `act` | `element` (a control is told what to do), `pointer`, `keys`, `text`, `launch` |
| `background` | `yes`, `element-only`, `no`: whether it works while another window is in front |
| `inputUnit` | What only one call at a time can use: `tab`, `window`, `desktop-session`, `device` |
| `needs` | What has to be there, in words |
| `dryRun` | Whether it can say what an action would do |
| `dataEgress` | `local-only` or `remote` |

and these methods, of which it needs those its manifest speaks of:

- `state()`: `{ok: true}` or `{ok: false, code, reason}`. It is asked before a call is placed, so it answers fast and changes nothing.
- `snapshot({target})`: `{text}` with a line for each control, `[ref=e1] textbox "Note" empty`, as in a tab. A ref never points at anything else later.
- `screenshot({target, input})`, `act({target, input, how, signal})`: `how` is the way the placement found. Stop when `signal` is aborted. Throw an error with a `code` that Waymark has, such as `STALE_REF`; never guess what an old ref meant.
- `targets()`: what is open now, `[{kind, id, title}]`.

`tests/helpers/channelContract.ts` checks what every channel has to do. The browser, in a real Chrome, and the channel in memory pass the same checks.

A channel that comes with Waymark has a folder beside `src/browser/`, such as `desktop`, and one line in `src/channels/builtin.ts`. The two folders do not know each other; `npm run lint:arch` sees to that.
