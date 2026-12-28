# Network rules: which way your proxies leave this computer

[简体中文](network-rules.zh-CN.md)

Waymark's proxy pool connects to nodes. A **road** is the way to a node: the same way as your other apps, around the VPN of this computer, through one adapter, or through another proxy first. Rules choose the road. They never change the node an account has, and they touch nothing but Waymark: no route, DNS or system proxy of this computer, and no other app.

## In the console

Open **Accounts > Network rules**.

1. The first card says whether a VPN is on, whether the pool goes over it, and how much each road has carried today.
2. **Which way out** has four ready answers, one press each. *Same as this computer* is how it was before 0.40. *Never use my VPN* goes around it; nodes that only answer over the VPN then do not work. *Save VPN traffic* goes out directly first and lets pages use the VPN only where that fails; script downloads never do. *Through a proxy first* sends everything into a port you name, such as the one your VPN app opens on this computer.
3. **Rules** are read from the top, and the first that fits decides: for which traffic, which road, which one if it fails, and how much a day at most. A rule can be switched off, moved, or removed. After each change there is an **Undo**.
4. **Try an address** says which rule an address meets and where it leaves, without opening it. **Check every road** asks each road for an answer.

Rules reach accounts that leave through the pool. For an account that wants no node, choose **Direct, by the network rules** as its exit: it goes out on the line of this computer and still keeps to the rules. **Direct** and **System proxy** stay outside.

## Rules from a program

To use policy without a pool node, run `waymark call network action=assign profile=reader node=none`.
This chooses `pool:none`: a managed entry on the computer's own line with no subscription
required. A first hop is then the exit. Plain `node=direct` or `node=system` leaves the
pool and its rules. Accounts sharing the computer's line do not consume node slots.

`waymark network rules get` returns the rules, named first hops, default road and four
editable presets. Save a policy as JSON. Use `waymark network rules test --file policy.json`
to run controls without saving; without `--file` it checks the rules in use. Use `set --file policy.json` to replace it. Preview a match
without sending a request: `waymark network rules explain --profile reader --purpose download --target https://files.example/a`.
MCP and POST /api/network use `action: "rules"` and `op: "get" | "test" | "set" | "explain"`.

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

The first enabled match wins. Optional conditions: profile, kind (account or anonymous),
purpose (browser or download lease), virtual (boolean), domainSuffix (one or several).
The browser purpose includes the whole tunnel, not individual requests inside TLS.
Rules keep the exit node; choose direct, system, interface:NAME, via:HOP or block.
Hops reference a local HTTP/SOCKS5 port or an owned node by name. Fallback checks
reachability before forwarding; it never replays a request. No match uses the profile
override or default. Remove rules with `{"rules":[],"hops":{},"underlay":"system"}`.

A limit applies to that condition on its first road, even after renaming or reordering.
On exhaustion, stop or take the next road for new connections. An active transfer stops
on the crossing chunk; bytes already received can exceed the limit. Counters flush every
second and at shutdown. Status keeps 30 days by default (`network.trafficDays`); use
`waymark network status --days 7`. The day follows the UI time zone or the computer.
A chunk is checked and counted on one day, also across midnight.
Pool controls, DNS, feeds, direct hosts and non-pool traffic are not metered.

If the counts cannot be saved, the page of the rules and `meterError` in the status say so. Traffic goes on and
limits go by the counts in memory, which are saved again as soon as that works. A history that cannot be read at
the start is left as it is, and only traffic since the start is known: put the file `road-usage.json` right, or
move it away, and restart.

## The road without rules

`waymark call network action=settings underlay=direct` binds pool traffic to the
physical IPv4 default adapter. `system` (the default) follows the host, including
its VPN. Use `interface:NAME` for an exact interface. Include `profile=reader`
to override the default; send JSON null for underlay to clear that override.
Settings use `network.underlay` and `network.profileUnderlays`.
Status reports the observed carrier and each managed path. A virtual adapter is
not proof of a paid subscription. Detection uses broad IPv4 routes, not every
destination. The pool rechecks at its health tick. An unavailable adapter closes
the path. A road change breaks existing tunnels and rechecks the node; the account
waits for its pinned exit. Pass a profile to test/nodes for that road's results.
Only node connections are bound, not feed retrieval, OS DNS or other applications.
On Windows a bound socket may not reach a node hosted on the same computer's LAN address.

## Let a script download through an account's exit

`waymark network proxy --profile reader` prints only a local proxy URL. Use it as the
HTTP and HTTPS proxy of a client on the same machine. `--anonymous` selects an existing
anonymous pool profile. Keep the URL private. The lease expires after one hour of
inactivity (`--ttl-seconds`), on revocation or on shutdown. For the lease ID use JSON
output or MCP `network {action:"proxy",profile:"reader"}` and end it with
`waymark network revoke LEASE`. No browser, cookies or controller credentials are shared.
This is a transport lease: it does not schedule or pace a script's visits.
Status counts HTTP body and CONNECT tunnel bytes, not provider billing or headers.

What the pool's own entry does with the traffic of a script or a browser:

- Either end of a tunnel can finish writing and still read the reply. A reset or a change of road closes both sides.
- It takes 64 KiB of HTTP headers per message, or the default of the runtime if that is larger.
  Set `network.ingressHeaderBytes` and restart for another size, for requests and replies alike.
- Chunked transfers keep their end-to-end trailers. Trailers and chunk framing are not counted.
- For `Expect: 100-continue` it waits for the answer from the other side before it invites the upload.
- WebSocket clients can use CONNECT, or a plain HTTP or WS address with Upgrade. The bytes after the switch are counted, frame headers included.
- It waits for the answer to a CONNECT or Upgrade as long as for the headers of a request. `network.ingressHandshakeMs`
  is another wait, 0 none at all, after a restart. A tunnel that is open is never ended for being idle.

## Accounts that share an exit

Status groups profiles by observed address. A new pool profile cannot claim a full
exit even if its selector is resolved later. `EXIT_IN_USE` identifies the group.
The default is one. Raising it through `network` settings requires both
`maxProfilesPerExit` and `sharingPurpose`. Existing assignments survive upgrades.
Lowering the limit does not disconnect profiles already admitted. They retain that
status during automatic failover and when a visitor rests. Changing the selector
requires admission again. A refused assignment is checked again after a restart.
The site budget stays shared. Visitor pushback does not suspend signed-in accounts.
