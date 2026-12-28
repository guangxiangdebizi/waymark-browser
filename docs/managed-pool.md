# Managed pool: core, failures and node-host resolvers

[简体中文](managed-pool.zh-CN.md)

This page covers how the managed pool (`network.subscriptions`, `profiles.<name>.proxy: "pool:..."`, see [proxy.md](proxy.md#the-proxy-pool)) gets its proxy core, why the core may not be running, and how to approve a resolver for node hosts that need one.

Which way the pool takes to its nodes, rules for it, daily limits and downloads by scripts: [network-rules.md](network-rules.md).

## Pool status

Run `waymark profiles`. Each profile that uses the pool has a `pool` entry:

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

`state` is `running`, `failed` or `idle` (not started yet). The status never contains a URL, a node's host name, a file path, a launch argument or an error message. The one part that names domains and resolvers is `resolvers.suggested` ([below](#node-host-resolvers)). The ledger records the same fields:

| Event | When |
|---|---|
| `network.kernel_unavailable` | The core is down. One entry for each distinct failure, not one for each retry. |
| `network.reconcile_failed` | A refresh failed while the core kept running. |
| `network.resolver_required` | A feed's own DNS settings send node hosts to a resolver that no approved mapping covers (`subscription`, `hosts`). |
| `network.resolver_conflict` | Feeds disagree on how to resolve the same node host (`subscriptions`, `hosts`). |

### Stages and causes

| `stage` | Meaning | Common `cause` values |
|---|---|---|
| `install` | No archive matching the pin could be obtained. `origins` lists the outcome for each source, for example `source-1:transport,github:integrity`. | `transport`, `integrity`, `size`, `deadline`, `missing`, `archive`, `unsupported` |
| `verify` | The approved binary is missing or its SHA-256 has changed. | `missing`, `integrity` |
| `spawn` | The OS refused to start the process. | `policy`, `denied` (`EPERM`/`EACCES`), `missing` (`ENOENT`), `unknown` |
| `exit` | The process started, then exited before its controller answered (`exitCode`; a Windows NTSTATUS is shown as `code`, for example `0xC0000428`). | `policy`, `exited` |
| `ready` | The process kept running, but its controller did not answer within 10 s. | `timeout` |
| `nodes` | No subscription node is available. | `unavailable` |

`cause: "policy"` requires evidence: either an exit status that only a code-integrity block produces (`evidence: "exit-status"`), or a Code Integrity event naming this exact binary since the launch (`evidence: "event-log"`; Waymark reads `Microsoft-Windows-CodeIntegrity/Operational` events 3033 and 3077 with `wevtutil qe` and does not change anything). Without evidence a refusal is `denied` or `unknown`. Node reports some refusals, such as an image hash rejection, only as `UNKNOWN`. If the account cannot read that log, the failure also stays `unknown`. An administrator can then check the log in Event Viewer (Applications and Services Logs > Microsoft > Windows > CodeIntegrity > Operational).

### Retries

After a transient failure (transport, deadline, early exit, readiness timeout, unknown), Waymark retries after 5 s and doubles the delay each time, up to 5 min. After a permanent failure (policy, denied, missing file, pin mismatch), it waits 15 min. Opening a page does not trigger a retry before that time. Restarting Waymark retries immediately. While the core is down, the profile's loopback listener refuses connections. A profile never falls back to a direct connection.

### Updates in server mode

An update can leave an external Chromium browser open and hand it to the new process.
The new process first takes the same loopback port again; a pool account also needs the
node it had. If the port is taken, the rules changed or the node is gone, the browser of
that account restarts. A proxy with a password is set up again from the local settings;
the handover file holds no address and no password. Proxy leases of scripts end with the
old process.

## Windows Code Integrity

On a PC with App Control for Business (WDAC) or Smart App Control, Windows may refuse to run the pinned upstream core. Its release is not Authenticode-signed (`NotSigned`). The Code Integrity log then shows events 3033 ("did not meet the signing level requirements") and 3077 for `mihomo.exe`, and the pool reports `cause: "policy"`. The archive can still match its pin: the pin checks the download, and the signature policy decides whether Windows runs it.

Waymark does not disable, bypass or work around these protections, and it does not route around the failure. The remedies require an administrator:

1. **Organization-managed App Control (WDAC).** Ask the policy owner to allow one specific binary through the organization's own change process. Usually this is a supplemental policy with a hash rule for that file, or a file path rule for a folder that only administrators can write to (for example `C:\Program Files\Waymark Core\`). The ConfigCI cmdlets `New-CIPolicyRule`, `New-CIPolicy`, `Set-CIPolicyIdInfo -SupplementsBasePolicyID` and `ConvertFrom-CIPolicy` produce such a policy. Deploy it the way your organization deploys App Control policies.
2. **Smart App Control.** It has no per-application exceptions. Waymark does not recommend turning it off. Use a core binary that your trust chain accepts (signed by a certificate your policy trusts), or use an existing proxy client that is already allowed and point the profile at it with a fixed `proxy` ([proxy.md](proxy.md)).
3. **Point Waymark at the approved file.** Configure `network.core.binary` (below) with the file's path and SHA-256 (`Get-FileHash -Algorithm SHA256 <path>`). Waymark runs it where it is, without copying it into its data folder, so a path rule or hash rule still matches it. Waymark also checks the pin before every launch, so a replaced file is never started.
4. Wait for the next attempt (`nextAttempt`) or restart Waymark. Check that `pool.state` is `running`.

**Signed distribution, evaluated.** Waymark could re-sign the upstream binary with its own certificate. That needs a code-signing certificate and a reproducible way to prove the signed file is the pinned upstream build, and it would still need each organization's App Control policy to trust that certificate. Waymark does not ship a signed core yet. Organizations that sign internally can sign the binary and then use `network.core.binary` with the signed file's hash.

## Test the nodes

`waymark network test` shows progress on stderr and prints the complete list.
Use `--no-wait` to detach.

`waymark call network action=test` returns a job immediately. Poll `action=status` for
`job.id`, `state`, `done`, `total` and `finishedAt`. Only `complete` is final; retry after
`failed` or `interrupted`. Identical concurrent requests join the job. The latest job lives
in memory. During a test, `alive` can include earlier results: `action=nodes alive=true`
marks tested rows `fresh` or `previous`; unmeasured targets are `pending` without the filter.
Set `action=settings testConcurrency=4` for a small router. Delay and exit probes share a
window that starts at two and grows until the control slows or a configured ceiling is reached.
A control probe through a previously responsive node halves it under pressure;
recovery adds a slot. Dead candidates alone do not reduce concurrency.

## Core sources

By default, the first time the pool is used, Waymark downloads the pinned release asset from GitHub. An administrator can configure other sources in the local settings file:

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

| Key | Meaning |
|---|---|
| `network.core.archive` | Absolute path to an offline copy of the release archive. Waymark tries it first. |
| `network.core.sources` | Up to 4 HTTPS URLs, tried in order after the archive. `{file}` and `{version}` are replaced with the asset name and the pinned version. Userinfo and fragments are not accepted. A token in the query string is kept, and status and logs show only `source-N`. |
| `network.core.github` | `true` by default: Waymark tries the GitHub release last. `false` means Waymark contacts only the sources you list. |
| `network.core.timeoutSeconds` | Total deadline for all sources (10–1800, default 300). A source that delivers no bytes for 30 s is abandoned for the next one. |
| `network.core.binary` | `{ "path": "<absolute path>", "sha256": "<64 hex>" }`: an executable approved by an operator, run where it is. It cannot be combined with `archive`, `sources` or `github`. |

Every archive, whether downloaded or offline, must match the built-in SHA-256 pin for this version and platform before Waymark extracts it. A wrong file from one source is skipped, and the next source can still succeed. `integrity` and `transport` failures are reported separately. Waymark never downloads anything you did not configure, except the GitHub default while `github` is `true`. Closing Waymark cancels the current download and all remaining sources. Waymark caches the verified core in `APP/data/network/v1.19.34/` and reuses it on later starts without downloading it again.

## Node-host resolvers

Some providers' node hosts resolve only through the provider's resolver. Their Clash feed then carries `dns.nameserver-policy`, `dns.proxy-server-nameserver` or `hosts` entries. Waymark imports only a feed's `proxies` list. It never imports a feed's DNS, hosts, rules or controller settings. When those settings cover node hosts, Waymark logs `network.resolver_required` and shows the number of affected hosts in `pool.resolvers.uncovered`.

When nodes with such hosts fail their health check, `pool.resolvers.suggested` (also in `waymark profiles`) gives the `network.resolvers` entry that resolves them as the feed does: `subscription`, `suffixes`, `servers`, `bootstrap`, and `hosts`, the number of failing hosts. Waymark never applies it: check that you trust these resolvers, copy the entry and restart. `withheld` counts resolvers in the feed that are not shown because `network.resolvers` would refuse their form (`system`, `dhcp://`, a `#proxy` suffix) or because their HTTPS path may be a personal token; read those in the feed.

To let such hosts resolve, approve a resolver for that subscription and suffix:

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

| Key | Meaning |
|---|---|
| `subscription` | The 1-based position of the subscription in `network.subscriptions`. The mapping applies to that feed's nodes only. |
| `suffixes` | 1–16 domains of at least two labels, without wildcards. A node host matches when it is the suffix or below it. Suffixes for the same subscription must not overlap. |
| `servers` | 1–4 resolvers: `udp://host[:port]`, `tcp://host[:port]`, `tls://host[:port]`, `https://host[:port]/path`. A host is an IP address or a name. A plain IP means `udp://IP`. Userinfo, queries and fragments are refused, so a resolver cannot be routed through a proxy. |
| `bootstrap` | Up to 4 IP addresses that resolve the servers' own names. Required when a server is given by name. |

Waymark adds a DNS section to the core's configuration only while at least one mapping applies, or while the pool has nodes of [public lists](proxy.md#lists-that-anybody-can-read). The section lists the exact node hosts of the mapped feed, not the suffix, together with their approved servers. It keeps `system` as the resolver for every other name, and it sets the bootstrap resolvers to the approved IPs (and the IP-literal servers) so the core never falls back to its built-in public resolvers. Other feeds and all other lookups resolve as before. The mapping is applied again on every refresh. The cached node list (`nodes.enc`, [sealed](secret-store.md)) stores a hash of each node's feed, not its URL, so the mapping survives a restart while the provider is offline.

If two feeds list the same node host and resolve it differently (different servers, or one feed mapped and the other not), the host is a conflict. Waymark leaves it out, logs `network.resolver_conflict` with the positions of the subscriptions involved, and lists it in `pool.resolvers.conflicts`. To resolve the conflict, give both feeds the same mapping.

With public nodes in the pool the section has a filter as well: an answer that names an address of this computer or of a private network counts as no such name, so nobody's list makes the core connect there. The hosts of your own nodes are exempt.

These resolvers only find the nodes. The names of the sites a profile visits are not looked up here: the browser hands them to the core, the core hands them to the node, and the exit resolves them. `egress.dns` in `profiles` shows where that happens (see [profiles.md](profiles.md#what-the-listing-says)).

### Limits

- Waymark detects resolver needs from a freshly fetched Clash YAML feed. A share-link feed carries no DNS settings, and the counts are not recomputed after an offline restart.
- Patterns are evaluated as in mihomo (`+.x`, `.x`, `*.x`, exact). `geosite:` and `rule-set:` keys are not evaluated.
- Bootstrap IPs from all applied mappings resolve any mapped resolver name.
- A WireGuard node of your own has the core look up the sites as well. While the pool has public nodes, a site in a private network has to be opened there by its number.
- A resolved host and a successful TCP handshake show the node is reachable. They do not prove a working proxy session: health checks still decide which node is used.
