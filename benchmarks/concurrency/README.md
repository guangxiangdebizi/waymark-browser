# Many agents at once, for days, and when things break

```bash
npm run build                                             # the runs start dist/ as a process of its own
npm run bench:concurrency -- matrix --plan                # what would run, and for how long
npm run bench:concurrency -- matrix                       # 144 runs, about 8 hours
npm run bench:concurrency -- matrix --smoke               # 4 runs without a window, about 4 minutes: does it work at all
npm run bench:concurrency -- longrun --hours 72           # 30 agents, a ledger of 100 MiB, a sample every hour
npm run bench:concurrency -- faults --engines electron,chrome --agents 10
```

Close other programs, choose the high-performance power mode, and leave the computer alone: `electron` and `chrome` open windows. Every result carries version, commit, system, processor, memory and power mode. `--out FOLDER` says where it goes; results to keep belong in `results/<date>-<commit>/`.

## Matrix

{1, 10, 30} agents × a ledger that is {empty, 100 MiB on disk} × {every third agent writes, all write} × {next turn when the last has ended, turns due at random times} × engine, three times each in a drawn order. Every run starts a new Waymark on new folders, warms up for 30 s and is measured for 120 s.

| Engine | |
|---|---|
| `electron` | The desktop app with tabs of its own |
| `chrome` | The desktop app with an installed Chrome in a window, its default; the app shows a live view of each tab |
| `server` | Waymark without a window. `--headless` hides its Chrome as well. Not part of the full matrix |

Narrow it with `--engines`, `--agents`, `--ledgers` (MiB), `--loads mixed,all-write`, `--arrivals closed,open`, `--repetitions`, `--warmup`, `--seconds`, `--every` (mean seconds between turns when `open`), `--seed`. The same command goes on where a run was stopped, and tries failed cells again.

`runs/*.json` has one file for each run, `summary.md` a table. What to know when reading it:

- A quantile is given only with ten observations beyond it: P90 needs 100, P99 needs 1000.
- A call that ran out of time (60 s, tab switches 10 s) took at least that long. It is counted so, and a quantile that falls on it is written `≥`.
- `open` turns are timed from when they were due, so a Waymark that falls behind is not measured only when it keeps up. Turns that were due and never begun count as cut off.
- A text is checked twice: the agent reads its page, and the page tells the site what was typed into it.
- Event loop delay is measured in the main process with a 10 ms timer, whose period is subtracted.
- The first frame after a tab switch of `chrome` is one of the live view. The picture in it can be up to 0.4 s old.

## Long run

The folder of `--out` is the run. The same command goes on in it after the sampler, Waymark or the computer had stopped, on the same data folder. `samples.jsonl` has throughput, failures, private memory, handles and processes of Waymark with its browsers, event loop delay, ledger size and the state of the proxy circuits. `gaps.jsonl` has every interruption with its reason: the exit code of Waymark, a signal, sleep, or that the sampler was killed. Hours count only while Waymark works. `report.md` gives the growth per hour, as the median slope within the longest time without an interruption.

The exit code is 3 when it was stopped and can go on. After a sudden restart of the computer nothing starts it again: enter the command in the task scheduler if that has to happen.

## Faults

Agents save numbered records on a local site while the browser is killed, Waymark is restarted, the site is unreachable, or all processes of Waymark are stopped for `--pause` seconds. The site's list says which records are lost (the agent was told that it is saved) or saved twice. After an error an agent looks before it repeats.

Not covered: a change of the network adapter, and real sleep of the computer. `sleep and wake` stops the processes while the clock runs on, which is what they see of it.

`bench.mjs` is the older single probe for one version against another. It has no archive and no repetitions.
