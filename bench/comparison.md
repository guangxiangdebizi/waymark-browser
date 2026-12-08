# Waymark 0.9 desktop memory

Baseline: `ab84a6d` with measurement hooks only ([table](memory-ab84a6d.md), [JSON](memory-ab84a6d.json)). Updated: `1d37e14` ([table](memory-1d37e14.md), [JSON](memory-1d37e14.json)). Both ran on the same Windows 11 machine with Electron 45.3.0, separate temporary profiles, and a loopback fixture. Each of two MCP clients opened 20 tabs. Half the tabs had 5,000 DOM elements, images and a timer. Each tab ran snapshot, read and click. The final ten cycles used explicit task stop and then closed the MCP session, so they measured cleanup without waiting through reconnect grace on every cycle.

## Main workload

Working set and private memory are summed from Electron app-process metrics. Working set can count shared pages in more than one process. The per-run tables give the process mix, WebContents, runtime tables and main-process RSS/heap/external memory.

| Stage | Baseline working set / private MiB | Updated working set / private MiB | Processes, baseline / updated | WebContents, baseline / updated |
|---|---:|---:|---:|---:|
| Startup idle | 566.7 / 315.0 | 549.1 / 302.6 | 5 / 5 | 3 / 3 |
| 40 tabs open | 5647.5 / 2278.9 | 5609.5 / 2288.6 | 45 / 45 | 43 / 43 |
| 40 tabs operated | 5732.0 / 2353.8 | 5702.7 / 2370.0 | 45 / 45 | 43 / 43 |
| Immediately after MCP closes | 5627.3 / 2325.7 | 5704.6 / 2371.8 | 44 / 45 | 42 / 43 |
| 60 s after MCP closes | 704.2 / 442.8 | 5489.5 / 2231.7 | 5 / 45 | 3 / 43 |
| About 60 s after tab cleanup | 704.2 / 442.8 | 672.5 / 433.8 | 5 / 5 | 3 / 3 |
| Next 10 tabs operated | 2004.7 / 951.5 | 2021.1 / 1002.1 | 15 / 15 | 13 / 13 |
| Next 10 tabs stopped, 2 s later | 776.3 / 519.3 | 759.3 / 524.4 | 5 / 5 | 3 / 3 |

The baseline started cleanup at MCP close. The updated app retained the two tasks for two minutes, then closed all 40 tabs. Private memory recovered from the 40-tab operated stage to the settled stage by **1,911.0 MiB baseline / 1,936.2 MiB updated**. The active workload did not show a private-memory reduction.

## Ten cleanup cycles

Each row is sampled two seconds after stopping a task and closing its MCP session. Both versions returned to five processes and three WebContents after every cycle.

| Round | Baseline working set / private MiB | Updated working set / private MiB |
|---:|---:|---:|
| 1 | 777.4 / 523.7 | 756.6 / 529.2 |
| 2 | 776.0 / 529.3 | 721.8 / 500.6 |
| 3 | 789.5 / 550.6 | 774.0 / 560.5 |
| 4 | 783.1 / 550.2 | 773.7 / 562.9 |
| 5 | 790.5 / 561.4 | 761.0 / 559.1 |
| 6 | 784.6 / 557.5 | 791.1 / 596.6 |
| 7 | 790.7 / 567.3 | 782.7 / 595.8 |
| 8 | 810.2 / 600.3 | 776.0 / 590.6 |
| 9 | 815.6 / 610.1 | 771.0 / 592.4 |
| 10 | 731.5 / 520.0 | 768.1 / 592.3 |

| Resident entries after round 10 | Baseline | Updated |
|---|---:|---:|
| Tasks / group indexes / recent task pages | 13 / 13 / 13 | 0 / 0 / 0 |
| Notice queues / snapshot hashes | 13 / 10 | 0 / 0 |
| Ref entries / work / viewport CDP sessions | 0 / 0 / 0 | 0 / 0 / 0 |
| Recent ledger entries / cached windows / closed-tab records | 1128 / 1 / 150 | 1128 / 0 / 150 |

The updated app returned its task, group, notice, snapshot, tab ownership, work and viewport-CDP tables to startup counts in all ten cycles. Recent ledger entries and closed-tab records are intentionally retained within limits. Private memory did not return to cold idle after ten cycles and was higher than the baseline in the final sample; the result establishes cleanup of the tracked state, not absence of other long-run memory growth.

## Scope

- The 40 extra same-site tabs used 40 extra tab processes on this fixture. Site isolation and process placement were unchanged.
- Ordinary tab discard and changes to background throttling were deferred. The measured extra tabs belonged to live tasks and were ineligible for discard; Electron's renderer termination can also affect unrelated tabs that share that renderer.
- Screenshot encoding and Chromium startup flags were unchanged. Automatic screenshots were disabled in this workload, and tab spellcheck was already off. The desktop regression separately verified that a historic PNG remained readable after cleanup.
