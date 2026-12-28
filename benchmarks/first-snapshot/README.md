# First snapshot after navigation

Run `node --import tsx benchmarks/first-snapshot/bench.ts 20 250` for 20 paired rounds with a 250 ms settling window. Use `0` as the second argument to measure immediate replies.

The benchmark uses two headless tabs on a local HTTP fixture. It alternates the order of the two conditions within each pair. Both navigate to fresh documents. The control omits only the preparatory selector query and the optional refresh of an existing probe world. Neither condition changes the snapshot code. The harness keeps evidence screenshots off for both.

JSON includes per-round measurements and medians in milliseconds:

- `nav`: navigation of a tab inspected after every move.
- `first` and `second`: consecutive snapshots, both checked against the rendered controls.
- `toFirst`: time from starting navigation to receiving the first snapshot.
- `unreadNav`: navigation of a tab never inspected.

`prepared` counts attempts, including one warm-up pair. The benchmark measures latency, not CPU time. Preparation never gates a reply, so an immediate first request can still share its cost.
