# Adaptive DNS for managed node hosts

The managed pool uses the existing [feed-scoped resolver settings](managed-pool.md#node-host-resolvers).
No new DNS server is installed or discovered. Browser destinations, system DNS and unrelated feeds
are outside the scope of this feature.

For example, if subscription **1** already has two approved resolvers for its node hosts:

```json
{
  "resolvers": [
    { "subscription": 1, "suffixes": ["node.example"], "servers": ["192.0.2.53", "192.0.2.54"] }
  ]
}
```

The IPs above are placeholders. Use the operator-approved addresses in the existing
`network` settings. A single server, unmapped hosts and conflicting mappings
retain their existing behavior. The pool does not copy DNS settings from downloaded feeds.

1. The first configuration uses all approved servers. If **every** node sharing an exact host
   fails the normal health check, the next reconciliation can test that name with each approved
   server. It checks at most four hosts per reconciliation, with a shared 2.5-second cancellation
   deadline. Checks send A and AAAA queries over the server's own transport: UDP, TCP, DNS over TLS
   or DNS over HTTPS, with its certificate checked. A server given by name is found through the
   approved `bootstrap` addresses, never through the operating system. No address is pinned or stored.
2. Only an endpoint that gives no answer (a timeout, a refused or cut connection, a name its
   bootstrap addresses cannot find) is temporarily omitted, and only if another
   approved endpoint returns an address. NXDOMAIN, a DNS refusal, missing records, HTTP errors and certificate
   failures are not counted as no answer. Without a positive answer the original list remains in effect.
3. Failed hosts can be rechecked after one minute. A recovered host with a reduced resolver list
   is rechecked after five minutes, on the next eligible health cycle. The pool discards samples
   when the name or resolver list disappears or changes. Samples are not persisted.

Pool status exposes aggregate `resolvers.adaptive.checkedHosts` (hosts with a retained sample)
and `reducedHosts` (hosts using fewer servers). A rejected core reload does not count as a change
to the active resolver list. The `network.resolver_adapted` event reports only the changed count.

Run `npx --no-install tsx --test tests/adaptive_resolvers.test.ts tests/managed_pool_dns.test.ts tests/issue_81_regression.test.ts`
for the loopback UDP, TCP, TLS and HTTPS, simulated core, refresh and cached-restart tests.
