# Proxy routing

[简体中文](proxy.zh-CN.md)

By default Waymark follows the system proxy, as it always did. With proxy settings it decides per address: mainland and intranet sites direct, foreign sites through a local proxy, in the same window, side by side.

## Settings

In the settings file (`APP/data/electron-settings.json` for the desktop app):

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

| Key | Meaning |
|---|---|
| `proxy.rules` | Checked in order; the first rule whose `match` covers the address's host decides. `match` is one host pattern or a list. |
| `proxy.rules[].server` | `direct`, or a proxy: `http://host:port`, `https://host:port`, `socks5://host:port`, `socks4://host:port`, `http://user:password@host:port`. |
| `proxy.default` | Where addresses no rule matches go: `system` (the system proxy; the default), `direct`, or a proxy. |
| `profiles.<name>.proxy` | A profile's own proxy ([profiles.md](profiles.md)): every address of that profile goes there, rules included. |
| `proxy.directHosts` | Hosts that go around the proxy in every profile, whatever its proxy is, see [below](#hosts-that-go-around-the-proxy). |
| `profiles.<name>.directHosts` | The same for one profile. |

Host patterns: `example.com` is that host only; `*.example.com` is `example.com` and every subdomain of it; `*` and `?` elsewhere are wildcards (`cdn?.example.com`); `*` alone is every host. Patterns are hosts only: no scheme, port or path.

### Which proxy an address takes

1. Loopback (`localhost`, `127.*`, `::1`: Waymark's own pages) is always direct.
2. A host on `proxy.directHosts` or on the profile's `directHosts` is direct.
3. The profile's own `proxy`, when the tab's profile has one.
4. The first matching rule.
5. `proxy.default`.
6. The system proxy.

Why there is no per-tab proxy parameter: Chromium sets proxies per browser session, not per tab, and a tab's session is also where its cookies are. A tab with its own proxy would need a session of its own, separate from the cookies of its profile, which is what profiles are for. So a proxy belongs to a profile, and rules by host cover the case of one task visiting sites that need different routes. For one account per exit, give each account a profile with its own `proxy`.

## Hosts that go around the proxy

An intranet site has an address that only your own network knows. A proxy outside of it cannot reach the site, so the page fails although the site is up. The exceptions of the system proxy go by the name in the address, never by the IP address behind it, and so do those of Chrome: an intranet host is covered only when somebody has listed its name.

Put such hosts on a list:

```json
{
  "proxy": { "directHosts": ["*.corp.example.com", "10.0.0.0/8"] },
  "profiles": { "work": { "proxy": "system", "directHosts": ["git.example.com"] } }
}
```

- An entry is a host, `*.` and a domain (the domain itself included), or a range of IPv4 addresses with at least 8 bits. A range covers addresses written as numbers (`http://10.1.2.3/`), not names that lead there: a name is never looked up to choose a way. `*` alone is refused; that is `proxy: "direct"`.
- **These hosts see this computer's own address.** Waymark never puts one on the list by itself.
- For one profile: `profiles {"action": "configure", "profile": "work", "directHosts": ["git.example.com"]}`, `waymark profiles --configure work --direct-hosts git.example.com`, or **Accounts** in the console, menu **…**. The list is set as a whole, and the profile's browser restarts.
- For every profile: `network {"action": "settings", "directHosts": [...]}`, or the page **Proxies**. The app's own tabs take it at once. A browser that runs keeps the old list until its next start; `afterRelaunch` names those profiles.
- It holds for the system proxy, a proxy of your own, the pool and the rules, in every engine. No browser can follow the system proxy and have a list of its own, so a profile with both goes through Waymark's local bridge, which asks the system for each connection. Where the system's answer cannot be told (an automatic configuration script without the desktop app), the bridge refuses the connection with `502`; it does not go direct.

## The proxy pool

Put your provider's subscriptions and single nodes into Waymark, and say which node each profile leaves through. Everything applies at once, without a restart. Three ways do the same: the console pages **Proxies** and **Accounts**, the MCP tool `network`, and `POST /api/network` with the same body.

| `action` | Arguments | What it does |
|---|---|---|
| `status` | | Subscriptions, nodes per region and the present exit of every profile |
| `nodes` | `region`, `query`, `alive`, `limit` | Lists nodes, fastest first |
| `add` | `url` or `nodes`, `insecure` | Adds a subscription, or node links (one per line, or a Clash `proxies` list). Saves nothing when no node can be read. `leftOut` names the nodes that did not go in and why, `ignored` the options of a link that Waymark has no use for |
| `remove` | `subscription` or `node` | Removes a subscription, or a node you added yourself |
| `refresh` / `test` | `test`: `region`, `node` | Reads the subscriptions again / measures delays |
| `assign` | `profile`, `node` | `node` is `auto` (the fastest), `region:US` (the fastest there), a node name, or `direct` / `system` to leave the pool. A new name makes a new profile |
| `rotate` | `profile` | Another node of the same choice, for `auto` and `region:` |
| `settings` | `failover`, `refreshMinutes`, `directHosts` | See the table below, and [the hosts that go around the proxy](#hosts-that-go-around-the-proxy), which need no pool |

A window that leaves through a chosen node:

```json
{"tool": "network", "action": "assign", "profile": "shop-us", "node": "region:US"}
{"tool": "windows", "action": "create", "profile": "shop-us", "url": "https://example.com"}
```

- A move inside the pool keeps the local port, so the browser and its tabs stay. Connections through the old node are closed. The new node is checked first; if it does not answer, nothing changes and the call says so.
- Entering or leaving the pool restarts the profile's browser and closes its tabs.
- Other profiles keep their ports and nodes.
- A chosen node that cannot be reached means pages do not load. Traffic never falls back to a direct connection.
- A subscription may hold nodes the core does not take. Those are left out; the others work. Where it takes none of them and does not say why, your own nodes go on without the [public lists](#lists-that-anybody-can-read).
- A subscription that cannot be read keeps the nodes it had. It is tried again a minute later, and when that fails too, later each time, up to `refreshMinutes`. Where a page names lists and only some of them come, the nodes from before stay beside the new ones, and the others are asked for again in the same way.

### Lists that anybody can read

Some sites give nodes away: a new file every morning, for everybody. Whoever runs such a node can see where its visitors go
and could change pages that are not encrypted, so Waymark keeps these nodes apart. Add the address as a **public list**
(console page **Proxies** → Add → Public list, or `network {"action": "add", "public": true, "url": "https://…"}`):

- **Only profiles without sign-ins may use them** (`cookies.anonymous: true`; what a profile is called does not count). An
  account never gets such a node, by no choice of `auto`, `region:` or failover, and giving it one by name is refused. A
  profile that keeps sign-ins from now on leaves its public node at once, and its pages do not load until one of your own
  nodes answers. A node that is in one of your subscriptions too counts as yours.
- **Give the page, not the file.** The address of a file is dead in a few days. For a page or an RSS feed that names new
  files, Waymark reads the newest 20 (`latest`) at every refresh and keeps what still answers.
- **None of them leads into your network.** A node with an address in this computer or in the network around it is left out,
  and a name that turns out to lead there counts as one that does not exist. Your own nodes may lead anywhere.
- **They come behind everything else.** Lists are read and their nodes checked while your accounts already work.
- **Where nobody has a use for the pool, nothing goes out.** Without an account on it, and with the visitors of the strategies
  at rest between two runs (`resting` in `status`), no list is read and no node is checked. The next one that needs a node
  waits a few seconds for both.
- Without `public`, an address that only names lists is added as a public list by itself. One that has nodes and could not be
  read as a subscription is refused (`feed-not-public`): it may be your provider's on a bad day.
- `assign` takes `public` for such a profile: the fastest node of the public lists. The [ready-made strategies](strategies.md)
  use these nodes by themselves.

**Where a node really leaves is measured**, for all nodes, once a day and in the background. A name is what somebody wrote:
of 116 nodes on one such list 48 named another country than the one they left from, and together they led to 41 addresses.
`region:US` goes by the measurement where there is one. `status` says how many different addresses the working nodes have,
because sites count visitors by address.

### In the settings file

Subscriptions and profile proxies can also be written in the local settings file, which is read at the start:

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

| Key | Meaning |
|---|---|
| `network.subscriptions` | HTTP(S) subscription URLs. Waymark imports nodes from a Clash YAML `proxies` list or from plain/base64 share links (`ss`, `vmess`, `vless`, `trojan`, `hysteria2`/`hy2`, `tuic`, `anytls`, `wireguard`, HTTP(S) and SOCKS5). URLs are sealed at the next start ([secret store](secret-store.md)). Subscription failures log the list index only. |
| `network.nodes` | Nodes of your own, up to 256: share links, or Clash proxies as JSON text. Sealed like subscriptions. What a link asks for and Waymark has no use for is named when it is added (`ignored`). A link that says that nobody checks the certificate of its server (`insecure=1`, `skip-cert-verify`) goes in only with `insecure: true`, or with **Add anyway** in the console: whoever is on the way to that server could read what goes there. For subscriptions and public lists certificates are always checked; `nodes` shows such a node with `certificate: "refused"`. |
| `network.publicLists` | [Lists that anybody can read](#lists-that-anybody-can-read): `[{"url": "https://…", "latest": 20}]`. Nothing in them is secret, so they are not sealed. An address that is among the subscriptions as well is a public list and nothing else. |
| `network.refreshMinutes` | Minutes between two readings of a subscription or a list (default `60`), as long as anybody uses the pool. Waymark can start with the last valid node list when the provider is unavailable. |
| `network.failover` | `off` by default. `same-region` permits another healthy node in the assigned region when the selected node fails its health check, and fails it again while others answer. Waymark records a change as `network.node_changed`. A website's response does not trigger a node change. |
| `network.nodeRegions` | Map node names to region codes. An explicit entry overrides the node's `region`/`country` or flag. Waymark does not switch to another region if the node's region is unknown. |
| `network.checkEgress` | `true` by default. Set `false` to stop the public IP checks, also those that find out where the nodes of the pool leave. |
| `network.checkDns` | `true` by default. The check also asks `edns.ip-api.com` which resolver looks up names for a running profile behind a proxy. Set `false` to leave this out. |
| `network.placeDays` | `7` by default. For how many days Waymark remembers the country, time zone and city of an exit address, so that starting many profiles does not use up what the services that know it answer one address in a day. After that it asks again, and where nobody answers, what it knew still holds for up to 30 days. `0` asks at every start. |
| `network.maxProfilesPerExit` | `1` by default. How many profiles may be given one exit, see [below](#several-profiles-behind-one-exit). |
| `network.maxBridgeConnections` | Open connections through Waymark's local proxy bridge, of all profiles together. Left out, 512 for each profile that uses the bridge, which is more than one browser opens; `0` is no limit. Beyond it a new connection gets `503`. In force without a restart. |

`pool:auto` assigns a healthy node when a profile first uses the pool and keeps that assignment across app restarts. `pool:region:US` uses the fastest node of that region and moves within it. `pool:<node name>` selects the named node. If Waymark cannot choose a node, the profile does not fall back to a direct connection.

On first use Waymark downloads the matching [mihomo release asset](https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.34) into `APP/data/network`, verifies its SHA-256, and starts its own process. The listeners bind to loopback. Waymark restarts a stopped kernel and shuts it down when Waymark exits. The managed profiles do not require Clash or its subscription cache. Alternate or offline core sources, Windows Code Integrity failures, pool status and approved node-host resolvers are covered in [managed-pool.md](managed-pool.md).

## Check a profile's exit

Run `waymark profiles`, or select a tab and read **Network egress** in the side panel. Waymark checks `myip.ipip.net` and `api.ipify.org` through the profile without sending its cookies. The display distinguishes differing IP addresses from a probe that failed. Results are cached for up to ten minutes. A **System TUN** entry means an active tunnel route can still affect addresses Waymark sends `direct`.

## Several profiles behind one exit

A site sees one address, however many profiles are behind it. So Waymark treats profiles that leave from the same address as one: the limits per site, the gap between pages and the pauses after a refusal count for all of them together. Another profile adds no visits.

Waymark finds this out from the exit check. Two local ports that lead to the same address are one exit; so are two profiles with the same proxy and the same login there. Another user name or password at one gateway is an exit of its own, unless both are seen at one address. The addresses are kept only as salted hashes. `waymark profiles`, the `profiles` and `network` tools and the page **Accounts & proxies** name the others in `sharedExit`:

```json
"sharedExit": { "id": "3f0c9a51d2be", "with": ["shop-2"], "measured": true, "overLimit": true }
```

A profile is given an exit only while fewer than `network.maxProfilesPerExit` profiles have it. The default is `1`. Before Waymark gives a profile another proxy address, it asks the echo services through that proxy where it leaves, for at most 4.5 seconds (not with `network.checkEgress: false`). If the exit is taken, the call fails with `EXIT_IN_USE`, `profiles` names who has it, and nothing is changed.

- Setups that shared an exit before go on working, and can be edited. They are marked with `overLimit`, and the console says so. The same holds for routes written into the settings file by hand.
- `direct`, `system` and profiles without a `proxy` use this computer's own connection. They are shown as a group and never refused.
- `pool:auto` and `pool:region:US` take a node that no profile has, and are refused only when every node they may use is taken.
- Proxies that send mainland sites straight and differ for the rest share the limits, and still count as two exits here.
- A proxy that does not answer the check is not refused. If it turns out to share an exit later, the listing shows it.

Reasons to raise the number: separate sign-ins for accounts you run yourself, language or region checks that need storage of their own, or test data kept apart from real data. More visits to one site is not a reason, because they are counted together. The setting is read at the start:

```json
{ "network": { "maxProfilesPerExit": 2 } }
```

## What uses the proxy

**If a request requires the account's proxy, Waymark refuses it when that route is unavailable.** The exceptions below explain which requests and name lookups can go directly.

Everything of the tab and its profile: page loads, the page's own requests, WebSockets, `download`, and `auth_status` probes. The last two are sent by Waymark, on the profile's route whichever browser the profile runs in; for tabs in the window they use the same session as the tabs (cookies and TLS). Behind a proxy, WebRTC stays on the proxied path. Loopback stays direct.

The icon in the tab strip belongs to it, too. For a tab in the window, the tab's own session asks for it, as Chrome would. Chrome and Edge ask for it themselves, and the window reads it from the files of their profile, about ten seconds after the first visit to a site. Waymark's own pages (strip, console, notices) load nothing from a site: their policy allows only what is Waymark's own, and their session reaches only this computer and the address Waymark listens on.

Two checks cover this behavior. `tests/all_exits_e2e.ts` exercises local fixtures using Node connection events and Chromium network logs. `scripts/exit-gates.mjs` checks that source files using known networking APIs declare their destination and route. This is a code review check, not a system firewall: it cannot verify the actual destination of each call in a registered file.

### What the rule does not cover

**The way itself**

- The proxy is connected to from here, and its own name is looked up here.
- Hosts you send around the proxy (`directHosts`, rules with `direct`) and this computer itself.
- A SOCKS4 proxy takes addresses, not names, so names are looked up here. Use SOCKS5 instead.
- An account without a proxy of its own (`system`, `direct`) goes like any browser of this computer, WebRTC and names included.
- An account that runs in Waymark's own window and got its first proxy after it was used in this run: pages leave through the proxy at once, but names that a page only hints at (`dns-prefetch`, the server of a call) can still be looked up here until Waymark starts again. The answer to the change says so. The same holds for every account in the window with `browser.memory.networkServiceInProcess: false`.
- A page that did not load: Waymark may look whether an address of your own network answers without the proxy ([below](#when-the-proxy-fails)). Nothing is sent there.
- With the console open in a browser of your own, a link to a site that you click there opens in that browser. In Waymark's window it opens in the account.

**What Chrome and Edge ask for themselves.** All of it goes through the proxy of the account, like its pages. Seen with Chrome and Edge 159 on Windows:

| Browser | Asks | For |
|---|---|---|
| Chrome | `clients2.google.com` | the time |
| | `www.google.com`, `accounts.google.com` | search, who is signed in |
| | `www.gstatic.com`, `update.googleapis.com`, `optimizationguide-pa.googleapis.com`, `content-autofill.googleapis.com` | keys, updates of its parts, models, forms |
| Edge | `edge.microsoft.com` | the time, settings, block lists |
| | `www.bing.com`, `nav-edge.smartscreen.microsoft.com` | search and shopping, whether an address is dangerous |
| Waymark's window | nothing | |

The updaters of Chrome and Edge are programs of their own that Windows starts; they are not part of an account.

**What Waymark asks for an account** goes through its proxy as well: `www.cloudflare.com`, `ipinfo.io`, `get.geojs.io`, `ipapi.co` and `myip.ipip.net` for the place of the exit, `edns.ip-api.com` for the resolver (`network.checkEgress`, `network.checkDns`).

**What Waymark asks for itself** belongs to no account and goes this computer's own way: whether there is a newer version, the models of the assistant, your webhooks, the storage for sync, subscriptions and public lists of the pool with their name servers and its core. Programs and scripts that you mount go where they want to.

## Proxies that ask for a user name

`http://user:password@host:port`, `https://...` or `socks5://...`. A profile with such a proxy has a local bridge of its own, a port on `127.0.0.1` that its tabs and Waymark's own requests for it go through in every engine. The bridge signs in to the proxy with the name and password of that profile. So several profiles can rent their exits from one gateway, with the same host and port and only another user name, and each leaves through its own. The bridge knows the `Basic` sign-in, and user name and password for SOCKS5; when the proxy refuses them the request fails with `407`, and nothing goes direct. SOCKS4 has no passwords, so such a setting is refused at startup.

User name and password are sealed at the next start ([secret store](secret-store.md)); the settings file then holds a reference. The password is never written to the ledger, the app log, `profiles`, `tabs`, `status` or error messages: those show `http://user:***@host:port`.

## When the proxy fails

A load that failed because of the proxy (`ERR_PROXY_CONNECTION_FAILED`, `ERR_TUNNEL_CONNECTION_FAILED`, `ERR_SOCKS_CONNECTION_FAILED`, ...) fails with `NAVIGATION_FAILED` as before, and the error also has `profile`, `proxy` (the proxy, without its password), `via` (`profile proxy`, `proxy.rules[N]`, `proxy.default`) and a `hint` saying the proxy failed, not necessarily the site.

When the connection was reset, ran out of time or got a `502`, `503` or `504`, Waymark looks whether the proxy is the reason. If the host has a private or special-purpose address (`10.0.0.0/8`, `192.168.0.0/16`, `100.64.0.0/10`, `198.18.0.0/15`, ...) and this computer can open a connection to it, the error says so: `directAddress` is that address and `example` is the call that puts the host on the list. For this check Waymark

- looks the name up only in a profile whose browser does so as well. A profile with a proxy of its own keeps names from the local resolver; there the reply only says that a name such as `intranet` or `git.corp` is one for a private network;
- opens a connection only to a private address, and sends nothing over it;
- does not load the page direct. Whether the site may see this computer's address is your decision.

## Rules and the system proxy

A rule list compiles to a PAC script. A PAC script cannot say "use the system proxy", so when rules fall back to `system` (no `proxy.default`), the desktop app asks the system proxy once at startup what it answers (for example `PROXY 127.0.0.1:7980`) and uses that answer for every address no rule matches. If the system proxy changes while Waymark runs (Clash switched off), restart Waymark, or set `proxy.default` explicitly. A system PAC that answers differently per address is reduced to its answer for `https://www.example.com/`. Without rules and without `proxy.default`, the system proxy is followed live, as before.

## The Chrome driver

With the Chrome driver (Playwright launching Chrome) proxies go in as Chrome switches (`--proxy-server`, `--proxy-pac-url`, `--no-proxy-server`), per profile; a proxy that asks for a user name is behind the profile's bridge there as well. One limit: rules that fall back to the system proxy need `proxy.default`. Waymark's own requests there use Node's network without a proxy; an address that the settings send through a proxy is refused with `USAGE` instead of being fetched directly.
