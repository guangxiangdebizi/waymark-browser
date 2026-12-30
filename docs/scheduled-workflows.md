# Scheduled workflows

[简体中文](scheduled-workflows.zh-CN.md)

> **2026-12-27 · 0.40.2** — The settings section previously called **History and storage** is now **Storage and sync**.

## Set a trigger

In **Schedules**, **Automations** or a script form, enter a sentence in Chinese or English. The controls below the sentence write it for you. Check the interpretation, time zone and next runs before saving. A new file or a predecessor has no predicted date. If the sentence is ambiguous, choose an example or clarify it. The parser runs locally and needs no model.

| Example | What happens |
| --- | --- |
| `every weekday at 8:30` | Monday to Friday, not a public-holiday calendar. |
| `tomorrow at 9 (Europe/Berlin)` | One run. A nonexistent local time is refused. |
| `every 15 minutes` | First run one interval after the anchor. |
| `after "Prices" succeeds` | Wait for a success. Replace `succeeds` with `ends` to include unsuccessful runs. A run that [waits at its draft](recipes.md#effects-and-grants) has done neither yet. |
| `when a file matching *.csv arrives in "D:/inbox"` | Start with an existing folder. The initial files do not count. New or changed files wait for the write to settle. |

A folder can be on another computer, such as `\\nas\inbox`. Windows signs in there with your account as soon as anything looks. A place that only an agent has named is therefore not looked at: the schedule is saved, stays off and shows **Waiting for you to look**. Allow it once, and every schedule may watch that share. A share you name yourself is allowed with it.

Preview with `waymark schedules when "every weekday at 8:30"` or `POST /api/schedules/when` with `{"text":"every weekday at 8:30","timezone":"Asia/Shanghai"}`. Supply the same sentence as `--when` in the CLI, or as `when` on a plan over HTTP or MCP. Use `{{before.summary}}`, `{{before.rows|map:link}}` or `{{files}}` in recipe inputs. A script can read the JSON file named by `WAYMARK_BEFORE`. The scheduler records the next pending trigger in the transaction that closes the previous run. Several triggers pending at the same time coalesce; a chain forwards the latest result, not a queue of all past results.

## Check a result over time

**Done** means the run completed. **Fewer results** means the amount is unexpectedly low for that schedule, even if the run completed. Open a schedule to see the amount and duration bars from oldest to newest. A red line marks a change of method. Check the change and the source before assuming that a script broke.

The record only includes known values: Waymark and browser versions, recipe, script or module identity and hash, site packs, profile, exit country and an input fingerprint. The method excludes the Waymark and browser versions. New inputs or another account start a fresh comparison. A change of implementation can be flagged at the boundary when the question remains the same. In exports `waymark.epoch` numbers comparable stretches in the retained history. The other `waymark.*` fields record context. A name collision with a returned column adds an underscore before the prefix. Older records without context have no known epoch.

**Tidy up** shows finished one-time schedules, schedules paused and untouched for 30 days, identical plans and repeated failures for two weeks. Inspect each reason, select only those you want, then **Move to trash**. Undo restores them. The list is advisory. Separately, `schedules.finishedDays` controls how long one-time schedules stay after completion before moving to trash (14 days by default, 0 to keep them).

### Comparison settings and limits

In **Storage and sync**, set **Recent runs to compare per schedule** (`schedules.healthHistoryRuns`). The default is 500. Set 0 to stop the comparison; the last outcome, history and exports stay available. To keep large results from blocking the console, the background reader stops after crossing 8 MiB of recent record text. Exports calculate method boundaries from the full retained history.

At least five comparable runs are needed. The detector compares recent counts by median and median absolute deviation, taking weekday and time into account. A previously constant count falling to a tenth can trigger immediately when the same weekday was observed and the size of the loss exceeds ordinary count noise. A missing weekday, a manual repeat moments later, or a drop from two rows to zero is weaker evidence. For series that have previously been empty, a streak of zeros also has to be unlikely under the historical empty-run rate. This check assumes roughly independent emptiness at a stable rate. A change in the business calendar can break that assumption. A run without an alert does not prove that its result is complete.

#### What the detector catches

These are **simulations**, not field estimates. Reproduce with `npx tsx --test tests/schedule_health.test.ts`. Each seed generates 200 histories per pattern with 6–90 daily observations. A false alarm counts once per history if any healthy prefix is flagged. The test then reduces the underlying amount to a tenth and measures the share flagged **at** each subsequent run. It does not count an earlier flag that disappeared.

The original detector flagged 11/1,200 healthy histories (seed 20261229). Adding the fixed-size rule kept 11/1,200 on this seed and raised first-run detection on nearly constant histories from 65.5% to 74.5%. The next seed (559777011) missed the <1% target: 17/1,200 false alarms, 15 on frequently empty histories. The current rule checks an all-zero streak separately. With a uniform prior on the empty-run probability, it requires the posterior predictive probability of the streak to be at most 0.001 if a zero was observed before. The two development seeds now give 6/1,200 and 9/1,200.

The fresh seed 1182673265 gave 6/1,200 (0.50%; 6 false flags in 50,795 checks). A rough 95% Wilson interval for the history rate is 0.23–1.09%, so the point estimate meets the target but cannot establish a population rate below 1%. The same pseudorandom seed is reused across pattern generators. Pattern mix matters, especially for intermittent data.

| Fresh simulation | Histories with a false flag | Detection on run 1 | Run 3 | Run 7 |
| --- | ---: | ---: | ---: | ---: |
| Random counts | 0/200 | 31% | 78% | 88.5% |
| Nearly constant | 0/200 | 65% | 100% | 100% |
| Growing | 0/200 | 35.5% | 76% | 87.5% |
| Shrinking | 1/200 | 52.5% | 97.5% | 100% |
| Quiet weekends | 0/200 | 42.5% | 72% | 80% |
| Frequently empty | 5/200 | 1.5% | 11.5% | 40.5% |

All 12 fixed-size cases (100, 180 or 1,000 rows after 7, 12, 28 or 45 daily runs) flagged a tenfold drop on the first eligible run. That guarantee does not transfer to the varying histories above. For sparse sources, compare against an independent count or expected file list before relying on the output.

## Compare groups over time

Calendar plans run at local times on selected weekdays. Comparison groups use fixed intervals in whole hours or days. A day is always 24 hours, even across daylight saving changes. Enter the anchor in the displayed time zone. Waymark stores it as a whole UTC minute. Leave it blank to use the minute you save the plan and run first one interval later. Check the displayed time zone and next run when editing on another device.

Group similar items on the same platform with similar publication ages and the same metric definition. Waymark checks that origins and intervals match and that sampling times form a continuous sequence. You need to check subject, age, traffic sources and other conditions for a fair comparison. Separate tracking known items from exploring new ones. Keep low performers in the sample.

### Create a group from one file

Copy the [group example](../examples/cohort-tracking.json). Replace the placeholder addresses, group name and metric. Verify that the pages expose the structured counts you need. The CLI previews by default. Add `--enable` after checking the preview to enable the plans and register the comparison rule. If any member fails validation, the whole operation rolls back. Reusing a group name creates no duplicate schedules.

```text
waymark schedules pool --file examples/cohort-tracking.json
waymark schedules pool --file examples/cohort-tracking.json --enable
waymark schedules tracks
waymark schedules results <track-id> --round 1
```

For existing schedules, enter the same tracking group, fixed interval and start time in the console. Run `waymark schedules track --cohort games-same-store-launch-week --metric ratings --take 1`. Registration includes only schedules enabled at that moment. Include at least two members and select at least one, leaving at least one control. Capacity depends on site pacing and the interval.

The file method staggers members one minute apart from the anchor. Each schedule stores its time and the comparison rule freezes it. In the preview, `spreadMinutes` gives the gap from first to last. For one site and exit, allow one visit per minute. An hourly group can contain 60 members minus minutes already taken by other enabled schedules for that site. In general the interval in minutes sets the upper bound. If the group won't fit, registration reports the maximum and refuses it.

`track` leaves existing schedules at their original times. If all start together, visits run in sequence and the last must still meet its recording deadline. This allows seven per hour or 31 with intervals of six hours or more. Old groups used identical times. If they exceed these limits, later samples arrive late. Remove and recreate those groups from a file. Near capacity, keep each page to about ten seconds or less to avoid losing later samples.

### How each round works

1. Registration fixes the members, schedule digests, metric, number to select, next round's start and each member's offset. Compare each member only to its own previous sample. Round one uses scheduled samples 1, 2 and 3. Round two uses 2, 3 and 4, and so on. Adjacent rounds share observations and cannot count as independent trials.
2. The first sample establishes a baseline. At the second, rank the change in count divided by actual hours observed. At cutoff, return the selected candidates and remaining eligible controls. Keep one sample per known final URL. Check aliases separately. Flag decreasing adjacent counts, missing values, changed sources, changed publication IDs, missed samples and timing deviations separately. With mixed types, too few samples or a tie at the cutoff, leave the selection undecided.
3. At the third sample calculate subsequent growth per hour the same way. Compute the difference between medians, `medianGapPerHour`, only with complete results for both groups. A negative value means candidates trailed controls. Missing later data gives `incomplete` with observed and total counts per group. Never substitute members or fill gaps with zeros.
4. Each member's recording deadline is its due time plus 10% of the interval, capped at 30 minutes extra. Results appear after the last deadline. Exclude manual tests and late data from rankings. Valid fields collected on time still permit raw count comparisons if model analysis fails. Reads recompute results from the records and fixed cutoffs without adding later information. Export before purging an original plan or you lose the ability to check the calculation. Register again after editing.

With a six-hour interval, select after about 6.5 hours from the first observation and verify after 12.5 hours, plus the stagger between members. One positive difference suggests a hypothesis. Before using a feature to guide production, test it in other periods and on held-out samples from the same platform. Check the work's own retention or revenue records. Comparisons never rewrite your methodology automatically.

Use the console for intervals, grouping and single-plan records. For bulk registration and group results, use the CLI or `POST /api/tracks/pool`, `POST /api/tracks`, `GET /api/tracks` and `GET /api/tracks/:id?round=1` locally.

### Available metrics

Supported explicit JSON-LD types are `VideoObject`, `VideoGame`, `SoftwareApplication`, `WebApplication`, `MobileApplication` and `CreativeWork`. Structured interaction counts supply `views`, `likes`, `comments`, `shares`, `downloads` and `plays`. `aggregateRating` supplies `ratings` (number of ratings) and `reviews` (number of reviews). The rating count tells you neither the average score nor the downloads. Waymark leaves undisclosed metrics unknown. If usage, saves, publications or payouts for an effect lack fields, connect an authorized data source separately. Check the group's URLs, metric names and schedule IDs to verify results.

## Create a daily schedule

1. Start this version of Waymark. Open **Schedules → New schedule** or the instance's `/home#/schedules`.
2. Enter a name, starting URL, local time, time zone and weekdays. Use one source per schedule and one fixed URL per video when comparing videos. Keep credentials, signatures and single-use links out of URLs. Select an account for its sign-in, proxy and browser engine. Leaving it blank selects the default profile. Schedule JSON and group files use `"profile": "name"`. Changing accounts starts a new source history. Deleting the profile causes a failure without falling back to the default.
3. To scroll, wait or visit another page on the same origin, select a saved site script. Otherwise Waymark reads directly. Eligible scripts contain only navigation, waits, scrolling, snapshots and reads. There is no step limit. Set the maximum duration, three minutes by default. Site scripts cannot run arbitrary code or submit forms. Absolute URLs must share the starting origin. For your own code see [workflow modules](#schedule-a-workflow-module).
4. Turn scheduled runs off, save and click **Run now**. Check the record against your intended content before enabling. Pausing stops the next automatic run and still allows manual trials. Wait for an active run to finish before editing.
5. For model analysis set `WAYMARK_SCHEDULE_ENDPOINT` (for example `http://127.0.0.1:8080/v1/chat/completions`) and `WAYMARK_SCHEDULE_MODEL` (a locally served model name) in the process starting Waymark. Only compatible local endpoints on numeric loopback addresses without authentication are supported. Choose the service yourself and ensure it keeps page content local. Blank instructions skip the model.

Example instruction — “Use the actual observation times to show changes in plays and engagement. Flag missing fields. Suggest one hypothesis about the title that I could test with other items from the same account and period. Say what would disprove it.”

## Schedule a workflow module

An ordinary visit reads one page. For pagination, comparisons across sites or assembling a table, write an [`.mjs` workflow plugin](plugins.md#workflow-plugins). Put its ID in `module` in place of `url`.

```json
{ "name": "Daily price comparison", "module": "price-watch", "limitMinutes": 30, "enabled": false,
  "time": "07:40", "timezone": "Asia/Shanghai", "days": [1, 2, 3, 4, 5, 6, 7] }
```

```js
// plugins/price-watch.mjs
export async function run({ runtime }) {
  const rows = [];
  for (const url of ['https://shop-a.example/lamp', 'https://shop-b.example/lamp']) {
    const page = await runtime.read(undefined, 4000, 'text', { newTab: true, url });
    rows.push({ url, price: /[\d.]+(?= EUR)/.exec(page.text)?.[0] });
  }
  if (!rows.some(row => row.price)) throw new Error('No price found on either site.');
  return { rows };
}
```

- **Trust.** The rules match `waymark plugin run`. Run `waymark plugin inspect price-watch`, review the code and add its hash to `ecosystem.trustedModules` in settings. Adding or removing a hash takes effect immediately. Saving or enabling an untrusted module returns `CODE_NOT_TRUSTED`. Waymark recomputes the hash before each run. Changed code or a changed manifest fails the run with the same reason before execution. Step-only manifests without `module` could perform unattended writes, so schedules reject them.
- **Results.** The run stores the return value as JSON in `result`. An array or `{ rows: [...] }` also gives a `rows` count. You can include a conclusion, images and files. There is no size limit. Above 256 KB the full result goes into the run folder. The record keeps a preview, total rows and full `resultBytes`. The run still succeeds. Individual reads and exports use the complete result. `waymark schedules runs <id>` returns about 1 MB of results starting with the latest and marks earlier ones `resultOmitted`. Fetch one with `waymark schedules runs <id> --run <run-id>`.
- **Retention.** By default files stay until permanent deletion of the schedule. Set a number of days in **Settings → Storage and sync** for schedule result files or use `schedules.resultRetentionDays`. After that period, cleanup removes only oversized results and module files. It keeps the record, conclusion and preview. `cleared` records when cleanup ran and the retention period. Individual reads show `resultMissing`. Each schedule keeps its latest large result and latest files and both from its latest successful run regardless of age. Cleanup runs at startup and daily. Changes during operation take effect a day later, giving you time to correct mistakes. The ledger records `audit.retention`. `schedules.runDays` does the same for whole runs, record included: the last 50 of each schedule, the last that succeeded, the last that says where it went or which files came, and every one you reviewed stay. Charts and exports then show what is left.
- **Failure.** An exception becomes the failure message, including its `code` if present. To keep partial rows, catch the error and include it in your return value.
- **Time limit.** The default is 15 minutes. Set `limitMinutes` to any positive integer. At expiry the run fails, `ctx.signal` fires, further `ctx.runtime` calls are refused and tabs opened by the task close.
- **Site spacing.** Wait for the site to become available and leave a gap after visits by other schedules. Each opened page counts toward hourly and daily limits. A module holds a site until it finishes. Between its own pages on that site it waits only the manifest's `guardrails.dwellMsRange`. This covers navigation, reads, new tabs, batches and scripts in `ctx.runtime` and `goto` on pages obtained from it. Other Playwright APIs, clicks and independent connections fall outside these controls.
- **Site refusals.** Verification, sign-in pages, 403 and 429 pause the site for other schedules too. Guest restrictions affect only guests as described under [site pacing](#site-pacing). The module receives `SITE_PUSHBACK` in `code`. Visiting a paused site or reaching its limit gives `SITE_PACED`. Both carry `origin`, `until` and `retryAfterMs`. Versions 0.31–0.32 used `SITE_COOLDOWN`. Catch the error to continue elsewhere. Otherwise the run fails.
- **Concurrency.** Three modules can run at once by default, separate from two page-reading slots. Set any positive integer in **Settings → Tabs and memory** or `ecosystem.modulesAtOnce`. Use 1 for the former sequential behavior. Changes apply at the next start without interrupting active runs or restarting Waymark. Scheduled modules wait for the following conditions to clear. The card explains the wait. Manual runs face only the first two restrictions and get a reason for refusal.
  - The same module is running under any schedule and could write the same file. Calls through `waymark plugin run` do not count.
  - All module slots are taken.
  - Another task is on a site the module visited last time. Waiting before launch consumes none of its time limit.
  - Another module is running and less than 1 GB of memory is available. This restriction does not apply to the first module. Starts are at least five seconds apart to let memory usage become visible.
- **Deadlocks.** Two modules can each hold a site the other needs. Waymark detects the cycle as it forms and returns `SITE_DEADLOCK` to the later module. Others continue. Catch it to visit another site. An uncaught error fails this run without counting toward consecutive failures. Visit shared sites in the same order to prevent a cycle.
- **Permissions.** Console safety options such as requiring a person for sensitive actions also apply to modules. A module can use all accounts. Creating, editing, running and deleting its schedule require `admin`. Account-restricted tokens cannot see these schedules.
- **Shared files.** Modules used to run one at a time. If two write the same file, stagger them or set concurrency to 1.
- **Downgrades.** Remove module schedules before returning to 0.30.0 or earlier. A schedule without `url` stops all scheduling on those versions.

Keep `url`, `script`, `profile`, `cohort` and `instruction` out of module plans. The module chooses accounts. Omitting `profile` uses the default. `ctx.profileFor('read')` returns the account in `tracks.readProfile` in the manifest.

### Present results on the card

The card shows the latest conclusion, status, time, first few rows and files. During a run, after a skip or on failure, the previous success remains visible below. Existing modules already get a table preview. Return an object like this for a summary, images and files.

```js
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function run({ runtime, folder }) {
  // Files in this run's folder stay with the record and appear even when omitted from blocks.
  writeFileSync(join(folder, 'daily.html'), '<h1>Daily price report</h1>');
  return {
    summary: 'Prices fell for 5 of 17 products. The largest drop was CNY 6.50.',
    blocks: [
      { type: 'metrics', items: [{ label: 'Price drops', value: 5, change: 2 }, { label: 'Lowest price', value: 129, unit: 'CNY' }] },
      { type: 'table', title: 'Details', columns: [{ key: 'name', label: 'Product' }, { key: 'price', label: 'Final price' }], rows: [{ name: 'Speaker', price: 129 }] },
      { type: 'markdown', text: '**Three items** need a price check.' },
      { type: 'link', url: 'https://sheet.example/a', label: 'Online sheet' },
      { type: 'image', path: 'trend.png', alt: 'Seven days of prices' },
      { type: 'file', path: 'daily.html' }
    ]
  };
}
```

| `type` | Fields | Display |
|---|---|---|
| `table` | `rows`, optional `columns` | Same as returning `rows` directly. Links are clickable. Expand text beyond two lines with a click. Phones show a card per row. |
| `markdown` | `text` | Headings, lists, quotes, code, tables, bold, italics and links. Images appear as links and HTML as literal text. |
| `metrics` | `items: [{ label, value, unit?, change? }]` | A few figures |
| `link` | `url`, optional `label` | HTTP and HTTPS only |
| `image` / `file` | `path`, optional `title` and `alt` | Resolve relative to `folder`. Copy absolute paths into it. A missing file gets an inline notice and the run still succeeds. |

- All blocks accept `title`. Combine `rows` and `blocks` freely. Unknown types display as JSON.
- The console treats site text as data and never executes it. HTML reports open in a new tab on an isolated origin without scripts or network access. Save charts that need scripts before opening them.
- The first table becomes the main export sheet. Each additional table gets a sheet. Workbooks and Markdown use the labels and order in `columns`. CSV preserves row keys and their order so programs can identify columns.
- Page-reading schedules show the page title and the start of the body on the card.

## Use the results

- Each run records the version, trigger, time, duration, source and plan digests, content fingerprint and basic features. Within a schedule, the start URL, script name, actual script digest and final URL identify the source. Redirects to different videos produce separate comparisons even with the same starting address. Check item identity yourself on pages that rotate content under one URL.
- For one unambiguous structured object, extract disclosed dates, duration and cumulative counts. Never combine objects. Compute changes only for metrics present in both samples. A single plan retains negative changes. Group selection flags them separately.
- The 7-, 30- and 90-day summaries count previous samples and distinct body fingerprints and compare current body length with the historical mean. Scheduled analysis uses earlier scheduled samples only. Manual inspection can include trial runs. The query covers at most 2,500 records with features, enough for hourly samples over 90 days. Reads take up to 32,000 body characters. Local analysis gets the first 12,000 plus title, features and accepted suggestions.
- Adopt a suggestion in the run history to include the latest accepted suggestion for that source in the next analysis. Reject it to withdraw it. Suggestions never change scripts or global methodology directly. If the model fails, keep collected features and leave the analysis empty.
- Plans and results live in a SQLite database under the tasks directory, separated by the default browser data directory (`schedules-<instance>.sqlite`). Module files and results above 256 KB go beside it in `schedules-<instance>-files/<schedule>/<run>/`. The database keeps the page title and roughly 280 initial characters of body text. Model output and existing browser audit records can contain more. Check before sharing. Removing a schedule moves it to the trash with its records and files intact. Restore it or purge it to delete everything permanently. By default it stays until purged.

## Scheduling and failures

While Waymark is open it checks at startup and every 15 seconds using `node:sqlite`. To avoid leaving it open, see [system timers](#start-from-a-system-timer). Neither method starts a powered-off computer.

Calendar schedules use the chosen time zone. Skip nonexistent times at daylight saving changes and use the first occurrence of repeated times. After sleep, catch up at most one slot from the last six hours, once the network is back or after 90 seconds without one. Record expired work as interrupted (`MISSED`) without repeated catch-up runs. Both catch-up and interruption records include `missed`, `missedFrom` and `missedTo` for the count, first and last missed times. The console might show “Missed once, March 10 at 08:00”. Exported tables include a count of earlier missed runs. Calendar plans count only selected weekdays. Clock changes preserve the correct counts for calendar and interval plans. If the clock of the computer was ahead for a while and is put right, plans are back at their next time ten minutes later.

Each instance defaults to two concurrent schedules for page reads, revisits or automations. Set a positive integer in **Settings → Tabs and memory** or `schedules.pagesAtOnce`. Modules have three separate slots by default. Collection strategies use their own browsers and queue beyond `collecting.atOnce` (default 3). A schedule never overlaps itself. Before dispatch a transaction claims the run and advances its next time.

Page reads default to three minutes and modules to 15. Override either with `limitMinutes` without an upper bound. At expiry a read-only automation returns what it collected and reports how much remains. Next time it starts with unfinished items and continues with the least recently read. It fails only if it read nothing. After a crash, mark the run interrupted when its lease expires. Claimed operations are never replayed. Check the task history before resuming. Dispatch stops when the browser is paused or unhealthy. Collection stops on navigation to another origin or verification requiring a person. The redirect request may already have gone out.

Run history, `schedule.run` ledger entries and the API include `startedBy` and, for interrupted runs, `stoppedBy`.

| `by` | Meaning |
|---|---|
| `clock` | Automatic run at the scheduled time |
| `catch-up` | Delayed because Waymark was closed or paused, or the computer was asleep |
| `person` | Started from the console or CLI. `via` identifies which. |
| `agent` | Started by an AI. `name` identifies the agent and `task` its task. |
| `trigger` | Program without a declared identity, such as a system timer or token-based script. `name` gives the token name when available. |

You can run paused plans manually and see who started them. Names are self-reported, with the same trust limits as other ledger names. Records through 0.36.0 lack these fields.

When a page fails to load, `code` explains why. The console and notifications show the explanation in your language. `netError` preserves the original browser code. What Waymark itself ends a run with is in `why`: a code and its values, such as the site and the time until which it rests. The console makes the sentence from it, in your language and on your clock; `message` is English, for programs and logs.

| `code` | Meaning |
|---|---|
| `HTTP_502` and similar | The site returned the indicated error status. Every status of 500 or higher counts as failure. Ignore the error page text. |
| `UNREACHABLE` | Connection refused, timed out or interrupted |
| `NAME_NOT_RESOLVED` | Incorrect hostname or DNS problem |
| `OFFLINE` | This computer has no network connection |
| `PROXY_FAILED` | Proxy connection failed |
| `TLS_FAILED` | Could not establish an encrypted connection, often because of a certificate problem |
| `NOT_OPENED` | Some other problem prevented opening the page |
| `ENGINE_BUSY`, `HOST_STARVED` | Local resources ran short |

## Revisit pages likely to have changed

When tracking many accounts or sections, fixed visits often find nothing new. Give the plan a list and a visit budget per round. Waymark prioritizes pages likely to have updates within the same total budget. In the console choose to revisit a group of pages or copy the [list example](../examples/adaptive-list.json).

```text
waymark schedules create --file examples/adaptive-list.json
```

| Field | Meaning |
|---|---|
| `items` | At least two `{name, url, weight}` entries. Weight defaults to 1. There is no fixed maximum. If the budget cannot cover all entries within `maxAgeDays`, saving fails with a suggested adjustment. |
| `visits` | Maximum pages per round |
| `maxAgeDays` | Maximum days between visits to each page, default 14 |
| `limitMinutes` | Round limit, by default five minutes plus 1.5 per page. Each page gets three minutes or the round limit divided by the number of pages, whichever is longer. |

- **Selection.** Estimate updates per day for each page. Rank by weight × rate × days since last visit squared. For random updates over *a* days, accumulated waiting time is proportional to rate × a². The highest score removes the most weighted waiting. Visit counts end up roughly proportional to the square root of the rate, leaving room for less active accounts.
- **Rates.** Use publication times from JSON-LD `datePublished`, `uploadDate` and `<time datetime>` over the last 60 days. Without dates, estimate from changes between visits. Ignore numbers so rising view counts alone do not qualify. Start pages with little history at the group mean.
- **Visibility delays.** Some sites withhold recent posts for days. Waymark records the age of each site's newest visible item. It reports a delay in the console only with enough evidence. A total publication count (JSON-LD `ProfilePage` with `WriteAction`) can reveal whether hidden items remain. When none remain, wait out the delay before visiting again.
- **Coverage.** When slots are tight, prioritize pages approaching `maxAgeDays`. Validation checks capacity on save and suggests sufficient values if needed. A site-wide pause can extend that interval.
- **Pacing.** Each page counts toward site and exit limits. Visit other sites while waiting for a gap. Pause sites that refuse visitors and continue elsewhere in the same round.
- **Records.** Each visit lists its reason (first visit, maximum interval or likely update), estimated rate, gap, score and number of new items. If no page is likely to have new material, record `skipped` with `NOTHING_NEW` without opening a browser.

Comparison groups (`cohort`) keep fixed times for fairness. Their rules and results remain unchanged.

### Offline replay

```text
waymark schedules replay                                   # Built-in synthetic data
waymark schedules replay --file my-history.json --visits 95
```

All three methods use identical visit counts and times and choose different pages. Replay opens no browser and uses no network. The synthetic data covers 60 pages with 0.05–1 updates per day, 30 visits per day, 14 days of learning and 14 days of measurement.

| Method | Mean discovery delay | Seen within 24 hours | Visits with new content |
|---|---|---|---|
| Rotate, oldest visit first | 22.6 hours | 51% | 39% |
| Daily, every 4.5 hours for pages updated in the last three days | 27.1 hours | 57% | 39% |
| Rate × gap² (used by schedules) | **19.8 hours** | **64%** | **43%** |

These synthetic results cannot predict your sites. To replay your own history, use `{"start": "…", "items": [{"name": "A", "site": "a.example", "posts": ["2026-01-03T08:00:00Z", …]}], "visitsPerDay": 95}`. Optional fields include `delayDays`, `totals`, `warmupDays`, `days` and `maxAgeDays`. Count unseen items as waiting until measurement ends.

## Site pacing

Pacing limits the load you place on a site. It makes no attempt to imitate human traffic. Each page opened by a plan, module or agent adds a row to the schedule database with site, exit, account, page type, time and outcome. Limits use these rows, combining accounts on the same exit and surviving restarts.

- **Site.** Use the registrable domain. `www.` and `m.` share limits. Distinguish local addresses and IP addresses by port.
- **Exit.** The route out of this computer can be a proxy address, pool node, direct connection or system proxy. At browser launch or when listing accounts, Waymark already measures the exit IP. Combine paths that share an IP (a /64 for IPv6). Store only a salted hash. Treat unmeasured paths separately.
- **Page type.** Combine the host and first path segment. Group numbers, `@account` names and IDs together, for example `space.example.com/*`.

Every visit must meet three levels of limits.

| Level | Limit | Default |
|---|---|---|
| Account | Scheduled pages open one at a time per account, even across sites | 1 |
| Site and exit | Wait at least 45 seconds after the previous visit ends, plus up to 20% | Fixed |
| | Rest 5–15 minutes after 60–90 consecutive visits. Registered comparison groups already stagger times and skip this rest. | `browser.cadence.awayEveryPages` and `awayMs` |
| | Hourly cap | 120 (`pagesPerHourBudget` × `tempo`) |
| | Daily cap of 12 times the hourly cap | 1,440, one per minute all day and the maximum at group registration |
| Exit | All sites combined get four times the single-site cap. This factor is a design choice without a measured basis. | 480 per hour and 5,760 per day |

While site A rests, due plans for B continue. Among available sites, visit the one waiting longest first.

### After a refusal

Verification, a sign-in page, 403 or 429 causes a three-hour pause. Another refusal after the pause doubles it up to 48 hours. Honor a longer `Retry-After`. A 503 with `Retry-After` counts too.

- A 403 or sign-in page pauses only that page type. Search can continue if only author pages are blocked.
- Verification, 429 or refusal of a second page type within an hour pauses the whole site.
- Refusal of an account affects everyone on that exit for the affected site or page type. Unsigned guests (such as `collect-1` for watches or profiles with `cookies.anonymous`) face more refusals. A guest refusal pauses guests only. Visit counts still combine so nobody visits more often. Other sites and exits remain available.
- If two sites refuse visits within an hour, `challengePenalty` slows all limits and intervals on that exit for three hours. If only guests faced refusals, slow only guests.
- A subsequent successful visit to the same page type by the refused account, for example after verification or sign-in, lifts its pause immediately. Keep any required `Retry-After`. Account success clears only account pauses and guest success only guest pauses.
- If a group member is refused, pause at least until the last member's scheduled time this round.

For a plan due during a refusal pause, skip opening the page and record `skipped` with `SITE_PACED` and the remaining `retryAfterMs`. For ordinary spacing, rest periods or hourly limits, keep it queued until eligible. Skip if the wait exceeds six hours. Manual **Run now** bypasses intervals, limits and pauses for testing. It still refuses when another schedule is using that site or account.

Agents get advice by default. If the site is capped or paused, `read` extends `cadence.nextDelayMs` until the next allowed visit. `resting` explains why. `otherSites` lists sites visited by that account and their availability. With `browser.cadence.enforce` set to `refuse`, opening a restricted page returns `SITE_PACED` and leaves it unopened.

Check where to go next with these commands.

```text
waymark schedules pace                                  # Sites visited in the last day
waymark schedules pace shop.example news.example --profile work
```

Use `GET /api/pacing?sites=a.example,b.example&profile=work` or MCP `schedules` with `{"action": "pace", "sites": [...]}` for the same information. Results sort by availability and include hourly and daily counts and caps.

Pages opened by agents in shard processes when browser sharding is enabled and pages opened by people in the window are outside these counts.

## Run once and exit with `waymark run`

For short tasks a few times a day, Waymark can check, launch, run, close, verify shutdown, write a receipt and exit.

```text
waymark run price-watch --until 50m --exit                 # Trusted module, schedule name or ID
waymark run job.json --until 10m                           # {"url": "..."} or {"module": "..."} with optional name, script, profile, limitMinutes
waymark run price-watch --then "python load.py"            # Start only after verified shutdown. $WAYMARK_RECEIPT holds the receipt path.
```

- **Instance.** Reuse a running Waymark on the same data and leave it open afterwards. Otherwise start on a free port with a background window. Leave saved tabs unopened and the saved list unchanged. Run just this job without disturbing other schedules. Opening the same data manually during the run reports the directory in use. Wait until it finishes. Use `--data DIR` for separate sign-ins, history and pacing.
- **Time.** `--until` covers everything, including memory and site waits. On expiry, signal `ctx.signal`. Save module results returned within ten seconds and mark remaining work. Page plans also keep their own limit (default three minutes). Without `--until` use the plan's limit. `--exit` makes the default explicit.
- **Shutdown.** Close tabs, engines and Waymark in order. Identify remaining processes by run ID, terminate only those and clean up their locks. Leave other instances alone. If the runner is killed, the Waymark it started closes itself. A Windows job object handles this on Windows.
- **Receipt.** Write `~/.waymark/runs/<task>/<time>.json` at startup and finish it even if shutdown fails. Keep the last 50 per task. At next startup, mark unfinished receipts `died`.

| Receipt `outcome` | Meaning | Exit code |
|---|---|---|
| `done` / `nothing` / `busy` | Finished / no work / the same task was running so this one never started | 0 |
| `more` | Time expired or someone stopped the task with work remaining | 8 |
| `failed` / `died` | Failure explained by `code` and `message` / vanished during execution | 1 |

Receipts also include `work` (pages and rows), `next` (next useful time), `closed`, `left` (processes still running) and `forced` (processes terminated forcibly). `--then` runs only after `done` or `more` and verified shutdown.

**Memory.** Wait for 1,200 MB of free memory before starting. Change this with `--memory`. A Linux instance with small local pages used about 530 MB for three pages and 790 MB for 13. The margin allows for larger live pages. If memory stays low until expiry, return `more` and `HOST_STARVED` without opening a page. Overload refusals by the browser also use that code and leave the failure count unchanged.

### Start from a system timer

```text
waymark schedules install "Daily price comparison" --until 50m
waymark schedules installed
waymark schedules uninstall "Daily price comparison"        # Or --all. Only timer entries are removed. Plans stay.
```

Install an entry in Windows Task Scheduler, macOS launchd or a systemd user timer. It runs `waymark run <id> --if-due` hourly at the scheduled minute. The schedule decides whether work is due, keeping time zone, weekdays, intervals and edits in one place. A changed minute updates the entry on the next run. On macOS repeat `install`. An entry goes along with an upgrade to another folder, unless it was made with `--app-dir`.

A check when nothing is due took about 0.2 seconds without opening the browser. Before launch, check in order for a paused or completed job, a future due time, a delay over six hours, backoff after repeated failures, an unchanged watched file and all target sites paused. Overwrite `last-check.json` each time. Run history and the console record skip counts and reasons.

- The browser needs a desktop. Entries run after sign-in even with the screen locked. Catch up on slots missed at boot within six hours. On Linux use `loginctl enable-linger` once to run without signing in. On a server without a display, install `xvfb` for automatic use.
- A running instance and a system entry can manage the same plan. Each slot runs once.

### Avoid unnecessary work

- **Consecutive failures.** Starting at the third, double the interval up to one week. The console reports slower retries. A success, including a manual one, or saving again resets it. Exclude local overload, offline periods and site refusals. Comparison groups are exempt.
- **No changes.** A module schedule can specify `"watch": "/data/inbox"` with an absolute path. Skip runs if that file or folder has stayed unchanged since the last success.
- **Module decisions.** Alongside `rows` return `next` (no new content before this time), `done: true` (all work finished, disable the plan) or `more: true` (work remains). `ctx.deadline` gives the deadline as a timestamp in milliseconds.

## CLI and automation

Use the CLI matching this release. Replace placeholders with URLs you have permission to visit. The example starts disabled.

```text
waymark schedules create --file examples/daily-metadata.json
waymark schedules list
waymark schedules run <id>
waymark schedules runs <id>
waymark schedules runs <id> --run <run-id>
waymark schedules runs <id> --format xlsx   # Export to downloads. Also csv, md and json, or Export on the console card.
waymark schedules enable <id>
waymark schedules review <id> <run-id> adopt
waymark schedules disable <id>
waymark schedules edit <id> --revision <revision> --file examples/daily-metadata.json
waymark schedules remove <id>            # Move to trash. Stop runs and keep records and files.
waymark schedules restore <id>           # Restore the previous enabled state.
waymark schedules purge <id> --confirm   # Permanently delete the trashed plan, runs and files.
```

Moving a plan to the trash also removes its installed timer. Repeat `install` after restoring if needed. See [bulk operations](several-at-once.md).

The console and CLI share local HTTP endpoints. Send JSON for writes.

- `GET /api/schedules` lists plans. `GET /api/schedules/:id/runs` lists the latest 100 runs and `GET /api/schedules/:id/runs/:run` returns a single full result.
- `POST /api/schedules` creates a plan. `POST /api/schedules/:id` replaces one.
- `POST /api/schedules/:id/{enabled,run,stop,review,remove,restore,purge}` manages plans and runs. Pass `{"due": true, "minutes": 50}` to `run` to run only if due and apply a time limit.
- `GET /api/pacing` returns site pacing.

External agents can submit reviewed plans, read results and review runs through the CLI. The browser never launches arbitrary system commands on its own.

## Evaluate a research project

For the same pages, model and success criteria, can a fixed collection script that sends the model only essential information reduce total task cost while preserving target field accuracy?

- [BrowserGym (TMLR, 2025)](https://openreview.net/pdf?id=5298fKGmv3) provides a reference for uniform cross-task evaluation. [WebVoyager (ACL, 2024)](https://aclanthology.org/2024.acl-long.371/) helps define and judge end-to-end browsing tasks. [Lost in the Middle (TACL, 2024)](https://aclanthology.org/2024.tacl-1.9/) motivates testing information placement. It cannot establish savings for Waymark.
- Fix tasks, page versions, human annotations and success criteria. Compare step-by-step agents, scripted collection and scripts with model analysis. Record all failures and interruptions. Report task success, field accuracy, end-to-end time and actual model use. Separate scheduling delay from execution time.
- `waymark schedules runs <id>` provides trigger, due time, start, execution duration, results, features and `startedBy`. Also retain the exact script, page and model versions and actual input and output tokens from billing. Character counts cannot substitute for usage. Passing local fixtures alone cannot support performance claims in a thesis.
- For offline reproduction use `node --import tsx tests/schedule_live_e2e.ts --clock` for a real clock and `node --import tsx tests/schedule_live_e2e.ts --shards` for sharding. Both use isolated temporary directories, local pages and a simulated model.
