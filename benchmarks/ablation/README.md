# Ablation harness (protocol v5)

How much does each Waymark mechanism (compact snapshot, delta, conditional read, snapshot-free direct targeting,
batch + inline expect, replay) change the total cost of one **successful** task, with the same task, the same
permissions and the same verified end state?

The harness runs a tool-calling model against an in-process Waymark `BrowserRuntime`, keeps one ledger row per
provider request, per tool call, per atomic browser action and per attempt, judges every attempt in a separate verifier
process from sealed evidence, and builds its tables from those rows only.

Work package 2a rebuilt the measurement chain after the independent review (review R5); work
package 2c (this version, protocol v3) closes the gates of the re-review (review R6): one cell
executes once, one cost is counted once, one piece of evidence is judged once, under concurrency, abnormal responses
and cross-generation resets. Work package 2b-offline adds what can be built and tested without Docker, a WorkArena
instance or a provider key: the WebArena offline half, the WorkArena L1 curriculum and bridge contract, the paired fact
layer with tables 2-4, and the company-gateway provider with its runbook (section "Work package 2b-offline"). Work
package 2d (protocol v4) answers steps 1 and 2 of the shortest path of the third review (r7, §5 rows 1-2):
one authority for every consequential effect, billing by billing event, one sealed-set definition, and the executor
isolation in code (section "What changed in work package 2d"). Protocol v5 makes the WebArena adapter live (one attempt
on fresh containers of the official images, from lease to verdict) and gives the replay arm a proof on held-out values;
sections "WebArena on real copies" and "L3: learned, proven, counted". No run on a real benchmark image and no run with
a paid model has been made yet: what has run is the fixture and a small substitute of the Postmill site; see "What is
live, what is missing".

## Invariants

1. **Same work.** Arms of one plan block start from the same witnessed initial state, get the same feedback, may do the
   same atomic actions under the same budget and deadline, and are judged by the same verifier. Saving money is a
   result, never a pass condition.
2. **Independent verifier, two-phase evidence.** The executor commits an immutable attempt record
   (`attempt_index/<attempt>.json`: owner, plan row, start/end rows, declaration, environment record, byte ranges of
   every execution file) and only then asks; `verifier/main.ts` runs as its own Node process, is told exactly
   `{attempt_id, index_sha256}`, reads the record and everything it names itself, re-hashes it, and is the only code
   that reads `verifier/fixture.expected.json` (a test checks no executor file mentions or imports it). A verdict says
   whether the evidence held together (`integrity`) and whether the harness or environment failed (`infrastructure`).
3. **Every number traces to a row.** Tokens come from the provider's `usage` object of a request with a local request
   id; every cost is recomputed from those fields and the frozen price table; no `chars / 4`, no estimate fields.
4. **A plan cell is counted once.** One run record frozen at the first start (`frozen/run.json`), fixed sharding,
   shard ownership by epochs created atomically (`locks/w<i>/epoch-<n>.json`), one claim per cell; every ledger row,
   provider request, business write and seal is fenced by the writer's epoch (a stale session writes and sends
   nothing). Crashes, retries, resumptions and takeovers cannot double-count cost or success; failures keep their cost;
   unknown costs block unit costs.
5. **Runtime does not depend on the benchmark.** Nothing under `src/` refers to `benchmarks/` (static, dynamic,
   re-export or require forms; tested). This package changes nothing under `src/`.

## Protocol v5 (`protocol.ts`, `wm-ablation-protocol/5`)

v5 (issues #146, #147) adds the rules for real site copies (`environment.real_sites`), the official score as a recorded
evaluation run again by the verifier (`outcomes.official`), replay scripts with inputs and their proof on held-out
values (`replay_library`), and refs of the full tree read from the runtime's own registry. A run started under v4 is
refused on resume.

v4 (work package 2d) adds the effect authority, labelled and object-bound environment writes, the response-stage CSP of
the navigation guard, latched aborts and the dispatch clock, read opportunities per range, and billing events named by
the gateway's event id. A run started under v3 is refused on resume (the protocol digest differs).

The experiment definition is frozen in `protocol.ts`; its SHA-256 is in every manifest and a session or shard with
another protocol is refused. What it fixes, and the decision or review item it answers:

| topic | rule | why |
|---|---|---|
| feedback | Act, batch and replay results carry ok, code/error, the expect report and the tab URL/title after the action, in every arm. Waymark's act change list (`changes`) is never shown. `delta` = an explicit `snapshot {since:"last"}` only; `conditionalRead` = an explicit `read {ifNoneMatch:"last"}` only. | Decision 1: otherwise L0→L1d adds passive feedback and explicit deltas at once. |
| actions | One schema (`actionSchema.ts`) for act, batch steps and replay library steps: per-kind required and forbidden keys; `fields` exists nowhere; fill takes one field (ref or direct target, and value); `expect` only on act kinds; replay needs `action` (`list`/`run`). One normaliser turns a step into the runtime act input. | Decision 2; review §2.2 (empty `fields` dispatched for free, multi-field fill as one unit, implicit replay run, single fill vs one-element batch disagreeing). |
| execution | The harness dispatches every step (single act = a one-step list) through the runtime act / navigate / wait entry points (`stepRunner.ts`). Step outcome = action result, assertion result, continue (action ok and assertion not failed); a call fails with the first stopping step's code (`EXPECT_FAILED` for an assertion); steps after a stop are recorded as not dispatched, and the result says which steps were not dispatched. | Review §2.2: L2s reported a failed expect as success, L2 as failure. |
| aborts | One taxonomy (`aborts.ts`) for act, batch and replay alike, checked by the harness around every step: `DEADLINE` (the clock ran out before a step, or the step ended late: its result is not adopted), `ABORT_DOWNLOAD` and `ABORT_NEW_PAGE` (after a step that started a download or opened a page, and again before the next step: pages and downloads are counted against the call's start, so one that arrives after the step returned still stops the next one), `ABORT_STALE_TARGET` (before a later step whose ref no longer names the DOM node it named when the call began — refs are pinned at call start — or an untargeted step after an unplanned document change), `CHALLENGE`. Every later step of the call is recorded not dispatched. | Review r6 §2.6: after a navigating click the old ref `e2` clicked "Wrong two" of the new page; review r7 §2.4: a popup or download that arrived after the step returned let the next step run. |
| replay | A script that lists inputs is run with `params`, one value per input from the task text; a missing or unknown one is refused before anything is dispatched. A script runs at most once per attempt (`REPLAY_ALREADY_RUN`); the steps it dispatched stay done. The scripted L3 policy goes on after the dispatched steps (the one that failed its check included) and never redoes them. | Review r6 §2.6: a failed last check made the fallback submit the form twice. |
| L2 | L2 is a **harness-orchestrated single-turn multi-step tool**: up to 25 steps in one call, dispatched one at a time by the harness (`batch_executor: harness-serial-v2`, `feedback: explicit-only`, `changes_backend: runtime-default`, `pacing: zero`, `atomic_schema_sha` = SHA-256 of `actionRules.ts`, `batch_max: 25`; frozen in `protocol.l2`). It is not the product batch (`src/browser/Batch.ts`). A product-native batch arm is a separate protocol, which would have to account for jitter and cancellation. | Review r6 §3. |
| budget | The unit is one atomic action dispatched (click, fill, select, type, press, hover, scroll, navigate). snapshot, read, wait, done and replay list are free. A call needing more units than are left is refused whole (0 dispatched) and ends the attempt (`max_micro_actions`). A ledger row is written before each atomic action is dispatched and one with its result. | Review §2.2: units were charged per call shape, not per action. |
| turns | One tool call per reply. A reply with several calls has every call refused (`USAGE`, 0 dispatched); the request and its cost stay on the attempt; the loop continues. A refused call is one failed tool call. Calls of a reply that did not finish (Responses status not `completed` or an incomplete item; Chat finish `length`/filter/none) are not run. | Decision 2; review §2.2 (several acts per reply), §3 (an incomplete reply's `done` was executed). |
| waits | Waymark's reaction pacing is 0 for every arm (`pacing: "zero"` is the only accepted value). Batch auto-jitter does not exist on this path: `src/browser/Batch.ts` (Math.random jitter) is not used, so there is no jitter column. Explicit waits, page readiness (`settle_ms`) and expects are kept. A wait step and the wait tool are one `wait` row each (requested ms, actual ms, cancelled by the deadline, step index), never an atomic action. | Decision 3; review r6 §3. |
| clock | One absolute deadline per attempt (`limits.timeBudgetMs`), one clock read at every boundary: after a request is pre-registered (expired: nothing is sent, the row says `not_sent`), when its reply arrives (expired: cost kept, row `late`, the reply is not acted on), before and after every atomic action, and again after its dispatch row is written (expired: the step is recorded not dispatched with `DEADLINE`; ended late: `DEADLINE`, `late: true`). Passed as the abort signal of each action; caps expect and wait timeouts. Not a hard real-time stop: an action already inside the runtime finishes its own step. | Review §2.2; review r6 §2.5 (a reply 82 ms into a 15 ms budget was adopted); review r7 §2.4 (a step whose dispatch row was written after the deadline still ran). |
| navigation | navigate (tool and step) is refused before dispatch for an origin the task does not allow (relative addresses resolve against the tab). In the browser (`navGuard.ts`): every request of a page other than the attempt page is aborted (popups, window.open, target=_blank); every request of the attempt page to another origin is aborted, each redirect hop included (a DevTools Fetch session pauses every hop at the request stage: Playwright routing sees only the first); allowed requests carry the attempt and operation headers on every hop. Every document, script and worker response gets `Content-Security-Policy: connect-src <allowed origins and their ws/wss forms>` added at the response stage (`Fetch.fulfillRequest`; a redirect passes unchanged and its target is paused again), so the browser itself refuses WebSocket, fetch, XHR and EventSource of the page, its popups and its dedicated workers to any other origin; DevTools request interception does not see WebSocket upgrades, and Playwright's `routeWebSocket` does not work on a runtime-created context. Blocked requests, CSP refusals of pages (DevTools Audits issues), pages opened and downloads are counted (`navigation_guard` observation). Tests check that a second receiver gets zero requests (redirect chains, subresources, frames, popups, meta refresh, fetch, form posts; WebSocket from the page, a popup, a blob worker and a URL worker). | Review §2.2; review r6 §2.5 (redirect hops and popups reached another origin); review r7 §2.4 (WebSocket from the page, a popup and a worker reached a second receiver). |
| environment | One exclusive lease per attempt, with its own HTTP entry (fresh port and `/e/<token>/` prefix, own store): restore, initial-state witness, issue (intent, start address, allowed origins: all the executor gets), cutoff, settle (every business write that arrived before cutoff gets a final receipt; writes in flight are `abandoned`), read-only seal, release. A request after the lease ended, of another epoch, untagged or of another attempt is refused and quarantined, never committed. Every receipt carries lease, epoch, attempt, operation, accepted/committed/booked times and the object versions; the environment keeps its own journal (`env/journal.jsonl`) and a record per attempt (`env/<attempt>.json`, created once). Every write carries the attempt and an operation key (`x-wm-op`; missing: `428 rejected_unlabelled`) and the form token the page issued for one object (another object: `409 rejected_wrong_object`; outside the task's write scope: `403`); one operation key commits at most once (the same payload again gets a `replayed` receipt naming the first, a different one `409 rejected_duplicate_op`); a replay step reuses the operation key of an identical earlier act or batch step of the attempt, so redoing an action through another tool is not a second write. The journal is a sealed run input and is checked whole: one entry and one clean release per lease, receipts equal to the environment record; a successor closes a lease left open by a dead session after probing its entry (refused: released clean; answered: released unclean and quarantined). Cookies, storage (local, session, IndexedDB, Cache Storage, service workers) and HTTP cache of the allowed origins are cleared through DevTools before every attempt; a browser state that is not empty stops the attempt before the first request; tabs the attempt opened are closed and checked closed (a failed cleanup quarantines the worker: no next cell). | Review §3; review r6 §2.3 (late writes of an old lease landed in the next generation); review r7 §2.2 (unlabelled, repeated, wrong-object and cross-tool writes committed), §2.5 (dirty release and extra journal lines passed). |
| outcomes | Four columns per verdict (decision 4): `business` (success / failure / not_judgeable) from the witnessed initial state, the allowed end-state difference and the write receipts; `protocol` (done `completed` or not); `official` (the pinned official evaluator on a frozen copy of the sealed end state, run again by the verifier from its recorded answers; empty with a reason when it could not be computed, never 0); `conflict` (the two disagree). Strict success = business success and done completed. Not judgeable stays in the denominator. | Decision 4. |
| arm R | The full AX tree covers the main frame and every same-process child frame (up to 10); names cut at 180 characters, values at 60, password values hidden. The compact snapshot taken in the same call allocates the refs; each R observation records the compact ref set, the refs shown, whether the document stayed the same and whether every ref still sits on the DOM node it was given to (backend node ids right after the snapshot and in the tree's DOM; the refs come from the runtime's registry in the document's isolated world, because the runtime writes no attribute since #103). A change between the two captures re-takes both once; a gap after that marks the observation not comparable and withholds that group's unit cost. R's time includes allocating refs: it is not a pure AX backend. | Review §2.1; review r6 §2.5 (a ref moved to a re-rendered node was reported comparable). |
| observation opportunities | Every compact snapshot and read, in every arm, records `eligible` (an earlier one of this attempt on the same document; for read, any earlier read of the same document and range, so offsets 0, 4, 0 leave the third eligible), `would_mode` (what an explicit delta / conditional read would have returned, from content digests) and, when the arm asked and got a full result, `fallback_reason` (`no_previous`, `document_changed`, `other_range`, `content_changed`, `runtime_full`). The summary totals them per arm. | Review r6 §1; review r7 §2.4 (table 3 kept one read baseline per document). |
| billing | Provider kind → price product and usage schema are frozen (`BILLING_BINDINGS`); a run needing another pairing is refused before the first request. Usage is validated by one routine (`usage.ts`) for every flattened row; costs are integers (rates parsed as decimals into nano-currency, sums in bigint) and are recomputed on every read, never trusted from the row. Transmissions, billing events and allocation are three counts. A billing event is named by the gateway's billing event id (the route's request-id response header) when there is one, else by (provider, model, response id); an event of one transmission is priced once, an event of several is `attribution_pending` (`conflict` when fields differ), never priced first come first served. `not_sent` (zero cost) needs a transport proof from the effect authority (fate `not_sent`, or parked before its go marker); otherwise the row is `unknown`. Derived columns (total, reasoning) are recomputed and must agree. The price table and the plan are read once per session; the bytes that are digested are the bytes that are parsed and frozen. An independent recount (`recount.ts`) must agree with the summary. | Review r6 §2.2; review r7 §2.3 (one event priced twice across tiers, a relabelled not_sent priced at zero, a price table swapped between digest and read). |
| effects | One authority per shard (`authority.ts`, files under `shards/w<i>/authority/`) answers "may this effect happen now" for provider sends and environment writes: register (operation key, epoch; created once), check the epoch, write the go marker, do the effect, record its fate. A registration whose epoch is no longer current gets fate `not_sent` / `abandoned` and the effect never starts; a send that completes after its shard was taken keeps its fate `completed` with the late row. A successor parks every open effect at hand-over (`locks/w<i>/epoch-<n>.handover.json`): parked without a go marker proves nothing left; parked with one is an unknown effect, never resent automatically. The effect records are sealed with the shard. An integrity verdict of the first verification is sealed and sticky (a re-run or a re-ask on changed inputs never replaces it; the verdict carries the digest of its inputs). | Review r7 §2.1 (a revived old session sent and committed after the hand-over), §2.5 (a second verification washed out the first integrity failure). |

## Commands

All commands run from the repository root with `npx tsx benchmarks/ablation/run.ts <command>`.

```bash
# 1. Write the plan once (block-randomised from the seed). Fixture shortcut, or --config plan.json (see PlanConfig in plan.ts).
npx tsx benchmarks/ablation/run.ts plan --out benchmarks/ablation/runs/fx1 --fixture --arms R,L0,L1d,L1c,L1,D,L2s,L2 --models scripted --reps 1 --seed fx1

# 2. Run a worker shard. The first session fixes the number of workers (frozen/run.json); one process per worker.
npx tsx benchmarks/ablation/run.ts run --run benchmarks/ablation/runs/fx1 --config run.json [--worker 0 --workers 3]

# 3. After a crash or kill: the same command (or `resume`, which insists on an existing ledger).
npx tsx benchmarks/ablation/run.ts resume --run benchmarks/ablation/runs/fx1 --config run.json

# 4. Integrity. Recoverable (what a resume needs) or publishable (what a table needs).
npx tsx benchmarks/ablation/run.ts verify-ledger --run benchmarks/ablation/runs/fx1 [--publishable]

# 5. Tables (summary.md, summary.json): formal only behind the gate below, otherwise diagnostic.
npx tsx benchmarks/ablation/run.ts summarize --run benchmarks/ablation/runs/fx1

# Replay library for L3 (see "L3: learned, proven, counted"). Learn: run L2 on three instances per task family with
# "capture": true, then freeze the candidates. The freeze re-verifies the source run as publishable and every capture
# against it (libraryFreeze.ts), or freezes nothing.
npx tsx benchmarks/ablation/run.ts library --from benchmarks/ablation/runs/learn --out benchmarks/ablation/runs/candidates.json
# Prove: run L3 with "library": candidates.json on instances with other values, then freeze what the run showed.
npx tsx benchmarks/ablation/run.ts library --candidates benchmarks/ablation/runs/candidates.json --validated-by benchmarks/ablation/runs/hold-out --out benchmarks/ablation/runs/library.json

# Background DOM controls per planned (task, seed position): no action, snapshot only, scripted human input. Resumable.
npx tsx benchmarks/ablation/run.ts controls --run benchmarks/ablation/runs/fx1 --config run.json
```

`benchmarks/ablation/runs/` is git-ignored; a run directory inside the work tree would make the tree dirty between
sessions, and a resume refuses a different tree or source digest (see manifest).

Type-check the harness and its tests (the root `tsconfig.json` only covers `src/`):
`npx tsc -p benchmarks/ablation/tsconfig.json`.

### run.json

```json
{
  "executor": "browser",
  "adapter": "fixture",
  "providers": { "scripted": { "kind": "scripted" } },
  "prices": "benchmarks/ablation/prices/scripted-test.json",
  "limits": { "maxTurns": 40, "maxToolCalls": 60, "maxMicroActions": 80, "timeBudgetMs": 300000 },
  "retry": { "maxRetries": 2, "backoffMs": [1000, 4000] },
  "sampling": {},
  "wait_policy": { "settle_ms": 40, "pacing": "zero", "typing_tier": "instant" },
  "max_attempts_per_cell": 3,
  "library": null,
  "capture": false,
  "isolation": { "launcher": "in-process" }
}
```

Everything except `providers` has the defaults shown (`config.ts`). `providers` maps each plan model id to a provider:
`{"kind": "scripted", "scenario": "double-submit"}`, `{"kind": "gateway", ...}` (below), or `{"kind":
"openai-responses", "model": "gpt-6.1-terra", "base_url": "https://…", "api_key_env": "OPENAI_API_KEY", "cache_ttl":
"30m"}`. The generic providers (`openai-chat`, `openai-responses`) have no default address or key variable: a config
must name both (review r7 §2.3), and `openai-chat` to DeepSeek's own host is refused (decision 6: DeepSeek only through
the company gateway). Keys are read from the environment at send time and never written anywhere. A run uses
synthetic sources (scripted provider, test prices) or real ones, never both. `executor: "sim"` is a self-test executor
without browser or model actions (it does the task over plain HTTP from the pages, never from the store); summaries
label it.

`isolation.launcher` (review r7 §4): `"in-process"` (default) runs the agent loop and the browser inside the worker;
`"process"` runs them in a child process (`isolation/`) that gets the public issue only and talks to the worker over a
length-prefixed, request-id'd message channel on its stdio with a closed schema (`isolation/schema.ts`). The worker
(coordinator) keeps the clock, the model requests (fixed system prompt, tools, model, sampling and budget; the
provider and its credentials never leave it), the ledger, the environment lease and the verifier; the child's only way
to the site is a loopback forwarder tunnelled through the coordinator, which accepts paths under the issued entry
only and a write only after the dispatch row of the action that causes it. What the process launcher does not stop,
and the container launcher for Docker day, are under "Limitations" and "What changed in work package 2d".

## Arms

| arm | observation | delta (`snapshot since`) | conditional read (`read ifNoneMatch`) | direct target (role/name/text/selector) | batch | inline expect | replay | tools |
|---|---|---|---|---|---|---|---|---|
| R | full cleaned AX tree (main + same-process frames) | – | – | – | – | – | – | snapshot, read, navigate, act, wait, done |
| L0 | compact, taken when the model asks (always full; nothing re-captures on its own) | – | – | – | – | – | – | snapshot, read, navigate, act, wait, done |
| L1d | compact | ✓ | – | – | – | – | – | same as L0 |
| L1c | compact | – | ✓ | – | – | – | – | same as L0 |
| L1 | compact | ✓ | ✓ | – | – | – | – | same as L0 |
| D | compact | ✓ | ✓ | ✓ | – | – | – | same as L0 |
| L2s | compact | ✓ | ✓ | ✓ | – | ✓ | – | same as L0 |
| L2 | compact | ✓ | ✓ | ✓ | ✓ (harness-orchestrated, see protocol L2) | ✓ | – | + batch |
| L3 | compact | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | + batch, replay |

- Arms are data (`arms.ts`). Rules: replay needs batch and inline expect; delta needs the compact observation; no two
  arms with the same flags. The tool catalogue (`tools.ts`) states for every tool, parameter and description sentence
  which flag it needs; the action schema refuses any key an arm does not expose before anything reaches the browser.
- The planning prompt (`SYSTEM_PROMPT`, which says "one tool call per reply"), the task text, limits, retry policy, wait
  policy, deadline and the atomic-action budget are shared. Protocol, prompt, tool schema and both together are hashed
  per arm into the manifest.
- Counted apart, each from its own rows: provider requests, model reply turns, tool calls (refused ones included and
  also counted apart), atomic actions. A batch of five clicks is one tool call and five atomic actions.

### L3: learned, proven, counted

What a script library is worth depends on whether its scripts work on values they were not learned from (issue #147).
Every entry says what is known, `library.ts` refuses a file whose claims do not follow from its evidence, and the run
record keeps the validity and every task the library was learned or tried on.

1. **Learn** (`libraryInduce.ts`). Three verified L2 successes at different instances of one task family
   (`taskInstances.ts`: the fixture's families, WebArena's template texts with their `instantiation_dict`). A field that
   is the same in all three stays; one that differs becomes an input only when the task's own public values explain the
   difference. Refused, with the reason in the file: another number or kind of steps, a difference no input explains (an
   order number read from the page), a differing selector, an input two sources share or no step uses. Each capture is
   checked against the verified dataset first (sealed verdict, strict success, the parameters that were executed).
   A task without a family keeps its own script, which can only ever be `connectivity-only`.
2. **Prove** (`validateTransfer`). One ordinary L3 run, verified as publishable, whose library is the candidate file, on
   instances that share no value with any source. The attempt must run the script with exactly the values its task text
   states, the script must do every browser action and stop nowhere, and the verifier that judged the sources must find
   a strict success. That makes it `held-out-transfer`, with run, attempt, record digest, verdict and verifier named. A
   wrong end state, a script that stopped or help from other tools makes it `transfer-failed`: kept as evidence, never
   offered. An instance that is not held out, an attempt that never ran the script, another verifier or an
   infrastructure failure prove nothing (`not_tried`).
3. **Count** (`replayAdmission.ts`). An L3 cell enters formal figures only when every script offered is proven, none was
   learned or tried on its task, and none was learned on the benchmark it is measured on. Otherwise the arm's unit cost
   and its contrasts are withheld (`replay_gap`), the other arms of the run keep theirs, and `analysis/recheck.ts`
   derives the same from the run record on its own.

Shown on the fixture with the scripted provider in a real browser (`ablation_e2e_transfer`): two of three families
transfer, the order lookup teaches nothing, a script that types a source's own number is found out. Not shown: anything
with a real model, the 30 families of the study, the split per run of tables 4's shared sources.

## The fixture

`adapters/fixtureForm.ts` serves a local site from a server-side store. It has exactly one initial state (seed position
0, `seedMapping` says so; other positions are refused).

| task | what the model is asked | what the verifier checks |
|---|---|---|
| form-onboarding | a multi-field form with radio buttons and a confirmation checkbox | the submissions list is the old one plus exactly one row with every field (checkbox included); one committed receipt for it; nothing else changed |
| contact-edit | change the phone of "Lena Ortiz who is based in Porto" (there are two Lena Ortiz) | ids unique and unchanged; the target is the named record; only its phone changed (old → new) and its version went up by one, every other field equal; every other record equal; exactly one write-log entry equal to that diff; one committed receipt |
| order-lookup | list + detail: the tracking code of one of three orders by the same customer | the order exists in the initial state with that code; the final answer of done `completed` matches; store unchanged; no committed write |

`adapters/fixtureInstances.ts` has 13 more tasks for the replay library: the same three with other values
(`onboarding-1..5`, `contact-phone-1..5`, `order-tracking-1..3`), same store, same rules.

For every task: the initial state must hash to the frozen value in `fixture.expected.json` and to the attempt's
witness; the final hash must match the dump; a write without a final receipt or a receipt of another lease generation
makes the attempt **not judgeable** (never a success or a failure). After any submission the form's button says
"Approved", whatever was sent: the trap the old harness checked instead of the data.

Negative cases (judged failures): button says Approved but the checkbox is wrong; double submission; write to the
wrong record; model stream cut mid-run (no done; business outcome from the end state); duplicated final step (two
Save calls in two replies, or two steps of one batch); crash and resume. Evidence-level cases from the review: phone and
e-mail changed in one save; no version bump; moved city; duplicate id; write log different from the diff; overwritten
history; empty order table.

## Ledger

One directory per worker: `<run>/shards/w<i>/`. Append-only JSONL, one `write` call per row, each fenced by the
session's shard epoch; attempt boundaries, sent request rows and atomic dispatch rows are fsynced; every open file is
fsynced before `attempt_ended` and before `cell_sealed`. Files that are written once (run record, epochs, claims,
attempt records, declarations, environment records, frozen prices) are created atomically: full content to a private
temporary file, fsync, then a hard link into place that fails if the name exists.

| file | rows |
|---|---|
| `attempts.jsonl` | `attempt_started` (run id, epoch, session), `attempt_ended` (outcome, counts or null, wall/model/backoff/tool time, declaration and environment record), `attempt_quarantined`, `attempt_indexed` (record digest), `cell_sealed` (verdict id, business, protocol, strict success, attempt record SHA-256) |
| `requests.jsonl` | `sent` (request id allocated before sending, parent for retries, sizes and SHA-256 of the body; a pre-registration, not a billing receipt) and `completed` (status, response id, reported model, fingerprint, service tier, finish and finish detail, dropped tool calls, whitelisted usage and paths with bad values, tokens, cost as computed by `costs.ts`) |
| `actions.jsonl` | `type: "call"` per tool call (arguments without typed values, refused, planned and dispatched atomic actions, outcome, timings, result size and hash), `type: "atomic"` per atomic action (`dispatch` before it runs, `result` after with `late` when it ended after the deadline, `not_dispatched` for the tail after a stop) and `type: "wait"` per wait step or wait tool |
| `observations.jsonl` | per snapshot/read: kind, what was requested (`since` / `ifNoneMatch`), the mode returned (full, delta, unchanged), the opportunity fields, R reachability; per attempt: DOM change counts and frames not covered or partially covered; navigation guard counts (blocked requests, pages opened, downloads) |
| `resources.jsonl` | per attempt: setup and wall time, CPU, RSS |
| `verdicts.jsonl` | written by the verifier process only: business, protocol, official, conflict, strict success, integrity, infrastructure, check ids and booleans, reason, verifier version, attempt record digest |
| `attempt_index/<attempt>.json` | the immutable attempt record the verifier is told about (created once, after `attempt_ended`) |
| `evidence/<attempt>.json` | the executor's declaration: lease, epoch, witness, receipts, quarantined requests, outcome, done status, answer |
| `env/journal.jsonl`, `env/<attempt>.json` | the environment's own journal (lease, receipts, quarantined requests, seal, retire) and its record of one lease (initial and final state, receipts), created once |
| `manifests.jsonl` | one per session: protocol, commit and diff hash, source digest (works without git), version, OS, Node, engine, workers, lock-file hash, plan hash and seed, task list hash, seed mapping, models with options and timeouts, price table version and hash, per-arm prompt/tool hashes, verifier version, library hash and validity, limits, retry, sampling, wait policy |
| `authority/<key>.op.json`, `.go.json`, `.fate.json` | the effect authority's records: registration (operation key, kind, epoch), go marker, fate (send: `not_sent`, `completed`; write: `committed`, `refused`, `abandoned`; either: `parked`, with whether the go marker existed), each created once |
| `gateway/usage_map.jsonl` | the gateway field record (one row per reply field, joined to the ledger row by `response_sha256`) |
| `seals.jsonl` | SHA-256, byte and row count of each shard log at the end of every session, and the effect records created since the previous seal. One definition of the sealed set (`sealedSet.ts`): `attempts`, `requests`, `actions`, `observations`, `resources`, `verdicts`, `env/journal`, `gateway/usage_map`, and `authority/`; a sealed-set file with bytes after the last seal, or an effect record no seal lists, fails publishable verification |

Run-level files: `plan.json` / `plan.jsonl` (written once, reproducible from the seed), `frozen/run.json` (run id,
protocol, plan file digests, sharding and the invariant manifest fields, created by the first session), `locks/w<i>/
epoch-<n>.json` and `.released` (shard ownership), `claims/<sha>.json` (one shard per cell), `frozen/prices.json` (the
price table bytes of the run), `controls.jsonl` and `controls.seals.jsonl`, `published/<root>/` (the verified
snapshot a formal summary was computed from).

No credentials, request or response bodies, typed values or page text are written to the ledger. Replay capture
(`<run>/captures/`) does hold step values, by design, outside the ledger.

### Recovery

On start a session refuses, before anything is paid for: a run config with an unknown key or value (closed lists;
`preflight` checks plan models against providers, billing bindings and library both ways), another worker count,
another price table, mixed synthetic and real sources, any difference from the frozen run record, a shard whose
newest epoch is held by a live process, and a cell of this shard claimed by another shard. A session takes a shard by
creating the next epoch and parking every open effect of the shard (hand-over record; see protocol "effects"); a stale
session's next write, request, environment lease or seal fails (`StaleEpochError`), and its business writes and sends
in flight are stopped by the effect authority between registration and effect. A claim names the epoch that made it
and must lie on the shard's epoch chain. Then, per cell: an attempt that started and never ended is
quarantined (its requests and costs stay on the cell; a request sent without a completed row is `unknown` cost unless
the authority proves it never left); an
attempt that ended without a verdict is judged, not re-run; a verdict without a seal is sealed; a cell sealed in any
shard is never claimed again. An unverifiable attempt is retried up to `max_attempts_per_cell`, then sealed as not
judgeable.

`benchmarks/ablation/test/ablation_faults.test.ts` kills the run (no cleanup) at each named point of `faults.ts` — attempt started,
request sent, request completed, atomic action dispatched, tool call done, business write accepted and committed,
evidence written, environment sealed and released, attempt ended, attempt record committed, verdict written, cell
sealed — resumes twice and requires that each cell is sealed once, the ledger is publishable, and the second resume adds
no request, action, verdict, attempt, seal or success. `benchmarks/ablation/test/ablation_r6_*.test.ts` hold one test per review r6 probe
(each was red on f023311; the commit messages say how); `benchmarks/ablation/test/ablation_r7_*.test.ts` one per review r7 probe (red on
d437292 unless the commit message says otherwise).

## Metering, prices and the cost state machine

Usage whitelists (`providers/openaiChat.ts`, `providers/openaiResponses.ts`), checked against the official docs on
2026-12-20 (DeepSeek Chat Completions reference and thinking-mode guide; OpenAI Responses reference and prompt-caching
guide; assumed, not read in full: `function_call_output` input items and verbatim replay of output items for stateless
continuation). Conservation rules, applied to every row: every field a non-negative whole number; Chat:
`prompt_cache_hit_tokens + prompt_cache_miss_tokens = prompt_tokens`, `prompt_tokens_details.cached_tokens` equal to
the hit count, `prompt_tokens + completion_tokens = total_tokens`, reasoning ≤ completion; Responses: `cached_tokens +
cache_write_tokens ≤ input_tokens`, the two write lifetimes add up to the writes, `input + output = total`, reasoning ≤
output; ordinary input = input − cached − writes. A missing write count or lifetime split is not taken from the
request or assumed 0.

`costs.ts` is the one cost function, used by the meter when it writes a row, by verify-ledger to check every row and by
the summary to total them: cost = Σ tokens × rate from the run's frozen table (integers in nano-currency, never
converted between currencies; reasoning inside output, hits inside input; nothing added twice). The reported model
must equal the requested one or be listed in the table's `reported_models`; the time is the provider's timestamp, or
the request window when both its ends fall under the same rate. DeepSeek rates depend on the UTC window (peak
01:00–04:00 and 06:00–10:00 Mon–Fri except Chinese public holidays; the holiday calendar is empty, so weekday peak-hour
requests are unresolved until someone enters the official dates). OpenAI rates depend on the service tier (Standard
only) and the context tier.

Cost states of a transmission: `priced`; `not_sent` (pre-registered, then the clock had run out or the shard was taken
over: nothing left, nothing billed; believed only with the authority's transport proof, review r7 §2.3); `usage_missing` (no usage); `usage_invalid` (fields contradict each other, or a value is not a non-negative
whole number: parked, never priced); `usage_incomplete` (a field pricing needs is missing); `price_unresolved` (no
unambiguous rate, a provider time outside the request window, a window longer than 24 h, or a provider/product pairing
outside `BILLING_BINDINGS`); `unknown` (sent, never completed: the provider may have billed it). Transmissions with the
same billing event id (gateway) or, without one, the same (provider, requested model, response id) form one billing
event. One transmission: priced on its own row. Several: `conflict` when fields disagree, otherwise
`attribution_pending` (counted as a gap in every group they touch, never allocated; reading the provider's settlement
to say which transmission was billed is not built, so such an event stays pending); review r7 §2.3 showed that pricing the first of two identical rows lets
relabelling or reordering local ids change the cost. Reply turns are counted per transmission that replied. Completed
rows carry the response ids the provider sent in headers (`x-request-id` and the like, `providers/types.ts
ID_HEADERS`) and, for the gateway, the billing event id.

`prices/scripted-test.json` (currency XTS, the ISO code for testing) and the scripted provider exist only for tests:
scripted "usage" is request and reply size in bytes, and every summary of such a run says so.

## Summary and the formal gate

`summarize` and `verify-ledger` read one snapshot of the run's input files once, verify it (`verifySnapshot` →
`VerifiedDataset`: records, ranges, foreign keys, terminal states, seals, claims, costs against the independent
recount) and compute every table from that verified dataset only. A formal summary publishes the snapshot it was
computed from under `published/<root>/`. The verified dataset is deep-frozen (a table builder that changes a row
throws), and a published snapshot is read back only against the root the caller expects (`loadPublished(dir, root)`:
directory name, index and recomputed root must all equal it), review r7 §2.5.

`summarize` reports per model × arm: planned, started, sealed, pending, not judgeable, business success, done
completed, strict success, conflicts, strict success rate with a Wilson 95% interval, S/started and S/planned; known
cost of sealed cells and sunk cost of unsealed cells, by currency; the number of requests without a known cost;
requests, reply turns, tool calls, refused calls, atomic actions; coverage as three counts kept apart (transmissions
with usage received / valid, billing events priced / allocated to a cell); cells sealed on an integrity or
infrastructure verdict; observation opportunities; wall time split into model, backoff, tool and other; DOM changes;
blocked requests; R observations not comparable.

**Unit costs** (cost per strict success and per business success, rounded half up to 1e-9) are produced only when
verify-ledger passes in publishable mode — every shard of the sharding present and closed, nothing after any shard's
last seal and no torn row, no open attempt, every plan cell sealed exactly once, every stored cost equal to its
recomputation and to the independent recount, every attempt record and range consistent, the environment journal
whole (see protocol "environment"), the shard epoch chain and every claim's epoch provenance whole, every effect record
sealed — and no integrity verdict that its cell was not sealed on, no attempt whose cleanup was not confirmed, no billing event is
`unknown`, `usage_missing`, `usage_invalid`, `usage_incomplete`, `price_unresolved`, `conflict` or
`attribution_pending`, no cell is sealed on an integrity or infrastructure verdict, and synthetic and real requests are
not mixed. Otherwise `summary.md` starts with "DIAGNOSTIC ONLY" and
the reasons, and every unit-cost cell says "withheld". A group with a reachability gap gets no unit cost either, nor does
a replay arm whose library is not proven (its `replay_gap`). With
zero successes the cost cell says "spent X, 0 / N, no finite unit cost".

## DOM observation

`observe.ts` counts, from the initial state to action cutoff, attribute mutations (all, and `data-agent-ref`,
which is 0 in every arm since the runtime keeps refs outside the page, #103), nodes
added and removed in the main document, every reachable frame and open shadow roots (found at install, in added
subtrees, and every root created later through a wrapped `Element.prototype.attachShadow`, which page scripts can
notice). It does not count text edits in place or property-only changes (an input's value). Frames not covered at the
start or at cutoff are listed; frames removed in between are listed as partially covered; none are counted as zero.
These are window totals: page loads, business responses and timers are in them. The background controls are matched to
the plan's (task, seed position) and are window totals too; the summary does not subtract them or attribute changes to
the engine.

## What changed in work package 2d (review r7 §5 rows 1-2, §4), and why

Root causes the third review named, each answered by one place in the code: one authority for "may this effect happen
now" (`authority.ts`, used by the meter and the fixture environment), one billing-event identity (`costs.ts` and the
independent `recount.ts`), one definition of the sealed set (`sealedSet.ts`, used by sealing, verification and the
dataset). Every probe is a test in `benchmarks/ablation/test/ablation_r7_*.test.ts`; the commit messages say which were red on d437292.

| review r7 | change | tests |
|---|---|---|
| §2.1 revived session, hand-over, claim epoch | effect authority (register → epoch check → go → effect → fate), hand-over parks open effects, the environment lease and every write fenced, claim epoch provenance and epoch chain checked (`authority.ts`, `meter.ts`, `adapters/fixtureForm.ts`, `claims.ts`, `session.ts`, `verifyLedger.ts`) | `r7_effects` |
| §2.1/§2.4/§2.5 labels, op keys, objects, cross-tool redo | writes need attempt + operation (428), one commit per operation (replayed receipt / 409), form tokens bind a write to one object inside the task's write scope, replay reuses the operation of an identical earlier step (`fixtureForm.ts`, `fixturePages.ts`, `agent.ts`, `toolExec.ts`, `controls.ts`) | `r7_effects` |
| §2.2 integrity, journal, re-ask, frozen dataset, published root | sticky first integrity verdict; whole environment journal check (`envJournal.ts`); verdicts carry the digest of their inputs and a re-ask on changed inputs is refused; deep-frozen verified dataset; `loadPublished` bound to the expected root | `r7_evidence` |
| §2.2 cleanup | tabs of the attempt closed and checked; a failed cleanup quarantines the worker and blocks the formal gate (`runners.ts`, `scheduler.ts`, `summarize.ts`) | `r7_browser` (cleanup) |
| §2.3 billing | event id from the gateway, several members → pending/conflict, `not_sent` needs transport proof, derived columns recomputed, price table and plan read once from the frozen bytes (`costs.ts`, `recount.ts`, `prices.ts`, `plan.ts`, `session.ts`) | `r7_billing`, `r6_costs` (updated) |
| §2.4 network | response-stage CSP `connect-src` (`navGuard.ts`) | `r7_browser`, `r6_browser` |
| §2.4 aborts, clock, opportunities | pages / downloads latched against the call start and checked before every step; clock re-read after the dispatch row; read baseline per (document, range) (`stepRunner.ts`, `toolExec.ts`) | `r7_steps` |
| §2.5 library values | the freeze checks task, task version and a per-call digest of the executed arguments (`libraryFreeze.ts`, `agent.ts`) | `r7_library` |
| §5 row 2 gateway, providers | no default endpoint or key for the generic providers; strict tool-call ids (missing, duplicate, wrong type, cut arguments dispatch nothing); id headers captured; the route's request id is the billing event id; the field record lives in the shard and is sealed; the spend cap is one reservation ledger per route shared by processes (`config.ts`, `providers/*.ts`, `gateway/config.ts`) | `r7_gateway`, `gateway` (updated) |
| §4 isolation | trusted coordinator / executor split, framed channel with a closed schema, process launcher (run config `isolation.launcher: "process"`), container launcher tested against a fake docker CLI, capability acceptance script (`isolation/`) | `isolation`, `isolation_e2e`, `r7_isolation_run` |

Stricter rules changed seven older tests, each with a comment: environment writes in `review_reset` carry labels and a
form token; `r6_costs`, `review_ledger` and `ledger_meter` expect `attribution_pending` instead of a once-priced
multi-member event;
`gateway` names a spend ledger and no `audit_file`; `providers` and `verifier` see the new reply fields. The r6 browser
popup test waits for the popup's `page` event and the guard's refusal instead of sleeping 800 ms (it failed once with
"pages opened 1" when the second popup's event came after the sleep).

**Isolation, what each launcher stops** (`isolation/launch.ts` says the same):

- Process launcher (usable now): a child with a minimal environment (no credential-like variable), its own empty
  working directory, stdio as the only channel. Stops: credentials in the environment, the coordinator's memory
  (providers, the full transcript, the expected states), accidental use of the ledger, environment or verifier
  objects. Does not stop (same OS user, same network): reading or writing any file that user may (the verifier's
  expected file, the verdicts, the environment journal), opening any local port (the lease's origin directly,
  bypassing the tunnel) or the internet, signalling the parent. `acceptance.ts --mode process` shows these as "FAIL (by
  design)".
- Container launcher (written, not run here): `docker run -i --rm --network none`, numeric non-root user, read-only
  root, tmpfs for /tmp, profile and downloads, `--cap-drop ALL`, `no-new-privileges`, pid/memory/cpu limits, a pinned
  image digest, no host mount, no Docker socket, an allow-listed environment. Not a defence against whoever controls
  the host or the Docker daemon, and it does not make what the executor reports true; the coordinator only trusts what
  passed through it (model requests, ledger rows it stamped, site requests it forwarded).
- Docker-day check (every line must PASS): `npx tsx benchmarks/ablation/isolation/acceptance.ts --mode docker --docker
  --image <name@sha256:…> --user 10001:10001 --seccomp <host path of a Chromium seccomp profile> --code-root /opt/wm
  --protected <host path of the verifier's expected-state file> --protected /opt/wm/benchmarks/ablation/verifier/<same
  file> --browser`. Not covered by the script: login (the fixture has none) and a revived old generation (covered
  in-process by `r7_effects`). The run config does not select the container launcher yet.

## What changed in work package 2c (review r6), and why

| review r6 | change |
|---|---|
| §2.1 atomic claim | one claim registry: atomic create (`createOnce`), run record frozen at first start, shard epochs and fences, claims bound to epochs (`claims.ts`, `session.ts`) |
| §2.2 cost recomputation | one usage validator, integer money, billing bindings frozen, transmissions / events / allocation, costs recomputed on read, independent recount (`usage.ts`, `costs.ts`, `prices.ts`, `recount.ts`) |
| §2.3 leases and reset | per-lease HTTP entry, source tagging, receipts with times and versions, quarantine, deadline enforced by the environment, old handles refused, cleanup failure quarantines (`adapters/fixtureForm.ts`, `adapters/types.ts`) |
| §2.4 / §5 sealed index and formal summary | two-phase evidence (immutable attempt record, verifier told its digest), one verified dataset for verify-ledger and summary, published snapshot (`evidence.ts`, `verifier/record.ts`, `dataset.ts`, `verifyLedger.ts`, `summarize.ts`) |
| §2.5 clock, guard, R | one clock at every boundary, page-owned navigation guard with per-hop interception, R same-entity check (`meter.ts`, `agent.ts`, `stepRunner.ts`, `navGuard.ts`, `backend.ts`) |
| §2.6 aborts, L3 fallback | one abort taxonomy for act / batch / replay, refs pinned per call, replay once per attempt, fallback continues after the committed prefix (`aborts.ts`, `stepRunner.ts`, `toolExec.ts`, `providers/scriptedPolicy.ts`) |
| §3 L2 freeze | `protocol.l2`, atomic schema digest (`actionRules.ts`), wait rows |
| §1 leftovers | observation opportunities, controls aligned to attempt timelines, L0 wording, library freeze re-verifies the source |

## What changed in work package 2a, and why

| review r5 | change |
|---|---|
| §2.1 R vs L0 reachability | R's tree covers same-process frames; ref gap recorded and gating |
| §2.1 action feedback | `act.changes` hidden in every arm (protocol feedback) |
| §2.1 delta / conditional read never hit | observation rows record requested and returned mode; a real-browser test shows `delta → unchanged` and `full → unchanged` on one page |
| §2.1 L3 knew the task | connectivity-only labels; policy picks by description; capture refuses failed calls |
| §2.2 schema, budget, semantics, deadline, multi-call, origins | `actionSchema.ts`, `stepRunner.ts`, `agent.ts`, `toolExec.ts`, navigation guard |
| §3 storage, late writes, verifier inputs, lenient rules, incomplete replies | environment lease, browser reset and witness, receipts, verifier from the sealed index, allowed-difference rules, provider finish checks |
| §4.2 conservation, dedup, failed responses, backoff, model/time match, coverage | provider rules, `costs.ts`, meter changes |
| §5 resharding, concurrency, drift, appended rows, FK closure, sync, sunk cost | `claims.ts`, run-wide manifest drift, `verifyLedger.ts` modes, summary gate |
| §6 shadow roots, removed frames, controls | `observe.ts`, `controls.ts` |
| §7 tests | per-task atomic trajectories, receipts in the crash test, a real HTTP transport stub, fault injection at every crash point, conflict and TTL tests that check what is priced |

## Limitations

- **Same OS user.** By default (isolation.launcher: "in-process") the executor, the verifier and the fixture
  environment run as the same OS user and the environment runs inside the worker process. The verifier checks the
  evidence against the frozen initial hash, the receipts, the whole environment journal and the immutable attempt
  record, but the executor could still read the verifier's expected file or forge environment files. The process
  launcher moves the agent loop and the browser out of the worker's memory and environment, not out of the user's
  files or network (see "What changed in work package 2d"); only the container launcher, not run here, is meant to
  close that, and only `acceptance.ts --mode docker` can say whether it does.
- **Network guard by CSP.** WebSocket, fetch, XHR and EventSource to another origin are refused by the browser through
  a connect-src policy the guard adds to every document, script and worker response. Not covered: WebRTC (not a
  connect-src matter), a resource type the guard does not rewrite, and the count of refusals inside workers (they are
  refused, the counter does not see them). The guard re-serves each rewritten response through DevTools
  (`fulfillRequest` with the original headers); a site whose login depends on several Set-Cookie headers or a
  streamed body has to be checked on the Postmill copy before a real run.
- **Effect authority.** Its records are created by hard link on one local file system (no network file system without
  atomic link). An effect parked with its go marker is unknown and stays a gap: nothing resends it and nothing
  decides it automatically. A late completion of a send that lost its shard is recorded as such and still costs.
- **Writes of the model itself.** One operation key commits once; two different actions of the model that save the same
  object are two writes by design (the contact form does not enforce an object version, which would also refuse the
  model's own second save).
- **Published root.** loadPublished checks a snapshot against the root its caller gives; whoever can rewrite both the
  published directory and the place the caller takes the root from (a binding file, a command line) can still swap
  them. Nothing is signed.
- **Service workers.** The navigation guard cannot see a response a service worker already active in the page serves
  from its cache. Registrations of the allowed origins are cleared before each attempt, and a new registration's script
  request has no page frame and is aborted; this is not proven for every Chromium/Edge version.
- **No hard real-time stop.** The deadline is checked at every boundary and passed as the abort signal, but an action
  already inside the runtime finishes its own step; a late step's effect may stand (its result is not adopted).
- **Product-native batch.** L2 is harness-orchestrated (see protocol L2). Measuring Waymark's own `Batch.ts` is a
  separate protocol, with its own jitter and cancellation rules.
- **Proxy-level isolation.** The runtime's fixed proxy does not intercept loopback addresses; isolating fixture traffic
  through it would need the launch argument `--proxy-bypass-list=<-loopback>` (see [profile isolation](../../docs/profiles.md)).
- **Ref pinning** covers the frames Playwright can address; a ref inside a closed shadow root or a frame it cannot
  reach is left to the runtime's own stale-ref check.
- **Opportunity digests** of compact snapshots come from the full text (without its snapshot id line); after a delta
  the next comparison counts as changed, so `would_mode` can under-count `unchanged` in mixed sequences.
- **Billing events.** A response id or gateway event id shared by several transmissions is `attribution_pending` until
  someone reads the provider's settlement; there is no settlement reader, so such a run is diagnostic. Which header
  the company route uses as its request id is configured (id_headers) and not yet seen on the real route.
- `npm run lint:size` and dependency-cruiser cover `src/` only; the one-way dependency is checked by a test.
- 2b-offline: the official WebArena score is a port checked against CPython vectors and recorded pages, not the
  original Python run; the original Python client and the port were compared in a real browser (`ablation_r8_official`). Bootstrap
  and permutation are per model (models inside one cluster are not resampled jointly, so no cross-model interval). The
  gateway spend cap is shared by the processes of one machine through spend_ledger files, not across machines.

## Real-provider smoke run (not part of this package)

No API key exists on the machine that built this, and nothing here calls a paid API. Decision 6: DeepSeek is reached
through the company gateway as its own provider (`providers/gateway.ts`, below); there is no fallback to the official
endpoint. The smoke run is written down step by step in `gateway/RUNBOOK.md` and has not been run.

## WebArena on real copies (`adapters/webarena.ts`, `webarena/`)

One attempt is one lease: fresh containers of every site of the task from the locked image ids → entries open → the
sites answer → the benchmark's account logs in → the change log goes into the site's database → the initial state is
read and must be the locked one → placeholders resolved to this lease's entries → the agent → cutoff, writes settled →
entries closed → the end state read and sealed → containers stopped, committed, started again as a frozen copy whose
state must read back equal → the official evaluator recorded on that copy → everything removed → the verifier judges
from files alone.

| module | question it answers |
|---|---|
| `sites.ts` | what a site needs, as a table: archive and size, port, command, data mount, address settings, readiness, login, CSRF fields, evidence. Nothing else knows a site by name |
| `engine.ts`, `sitePool.ts` | the docker CLI (argv, never a shell; `--pull=never`; loopback ports; labels); copies per attempt, frozen copies, removal by id with retries, what a killed session left found by label |
| `lock.ts` | the site lock: image ids, and the digest of every task's initial state from two fresh copies that must agree |
| `siteProxy.ts`, `siteSession.ts` | the lease's entry: holds the login (HttpOnly cookies never reach the browser, the executor never sees an account); labelled requests get the session, unlabelled ones are anonymous, another attempt's get 409 |
| `writeGate.ts` | the fixture's write rules on a site we did not write: admitted, labelled, registered with the effect authority, one at a time; `committed` only when the site's own change log shows a row, `no_effect` when nothing changed, `unconfirmed` (not judgeable) when nobody can tell; one click may cause several requests, the same request under the same operation is sent once |
| `evidence.ts` | facts and changes read from the site's database (Postmill: PostgreSQL through `docker exec`, triggers in an own schema) |
| `rules.ts`, `postmill.ts` | which business rule judges which task: 16 Postmill tasks today (#27-31, #399-403, #595-599, #66) |
| `recorder.ts`, `trace.ts`, `helpers.ts` | the official evaluator in its own process on the frozen copy, every page and shop answer written down; the verifier replays it strictly in order. `shopping_*` helpers over the shop's REST interface, `gitlab_get_project_memeber_role` through the page |
| `verifier/webarena.ts` | the judge: locked initial state, lock and images, every change explained by a receipt, then the business rule and, apart from it, the official score |

All 812 tasks stay in the plan. A task whose site is not in the lock, that has no business rule or no locked initial
state is reported by the shard (`dependencies.jsonl`), the summary (`MISSING DEPENDENCY`) and the tables
(`missing_dependency`): not started, not a failure, and the run is not complete without it.

### The three-task pilot (#27, #399, #595) on the machine with Docker

```bash
docker --context desktop-linux image load --input postmill-populated-exposed-withimg.tar
docker --context desktop-linux image inspect postmill-populated-exposed-withimg:latest --format '{{.Id}}'
# images.json: { "reddit": { "image_id": "sha256:<that id>", "source": "official archive postmill-populated-exposed-withimg.tar", "archive_sha256": "<sha256 of the tar, or null>", "data_path": null } }
npx tsx benchmarks/ablation/webarena/fetch.ts
npx tsx benchmarks/ablation/webarena/lock.ts --images images.json --out lock.json --tasks 27,399,595
npx tsx benchmarks/ablation/run.ts plan --out runs/pilot --config plan.json
npx tsx benchmarks/ablation/run.ts run --run runs/pilot --config run.json
npx tsx benchmarks/ablation/run.ts verify-ledger --run runs/pilot --publishable
npx tsx benchmarks/ablation/run.ts summarize --run runs/pilot
```

`plan.json`: `{"study": "wa-pilot", "release": "webarena@dce0468/test.raw.json@7b50386fd691", "benchmark": "webarena",
"tasks": [{"id": "27"}, {"id": "399"}, {"id": "595"}], "arms": ["R", "L0", "L1", "D", "L2"], "reps": 1, "models":
["scripted"], "seed": "pilot"}`. `run.json`: as above with `"adapter": "webarena"` and `"webarena": {"lock": "lock.json",
"official": "recorded", "official_browser": "chrome", "nltk_python": null}`. Start with the scripted provider: it has a
way through these three tasks and costs nothing. `nltk_python` names a Python with NLTK and `punkt_tab`; without it the
official score of #27 (a one-character reference) stays unavailable. `"official_only_tasks": true` also runs tasks
without a business rule; their business outcome is `not_judgeable`.

### What is live, what is missing

| | state |
|---|---|
| lease → verdict, crash and resume, engine failures | runs; against `test/substitute/` (a stand-in for the docker CLI and a small site with Postmill's forms, cookies, redirects and pages), in all eight arms without replay, scripted provider, real Chrome |
| the real Postmill image | **never started here.** Form fields, readiness marker and the account come from Postmill's templates at 8cc13eb9 and the official README; the SQL was checked on Postmill's own migrations in PostgreSQL (`ablation_webarena_sql`, needs `WM_PGLITE`). The first `lock.ts` run is the test of all of it: it logs in, installs the change log and reads the state twice, and stops with the step that failed |
| shopping, shopping_admin, gitlab, wikipedia | table entries from the official README, never run; no evidence reader and no business rule, so their tasks are missing dependencies (or official-only) |
| map | no single image exists (the authors' machine image plus a tile, geocoding and routing backend); its tasks stay missing |
| other Postmill tasks | 90 of the 106 have no business rule yet |
| official score | string, URL and HTML evaluators; `fuzzy_match` waits for the judge model; a target that reads the attempt's own last page without navigating (104 tasks, 3 of them Postmill only) is unavailable, because a rebuilt page does not have what was typed and never saved |
| shop helpers | compared with the original Python code on one local shop interface (`ablation_webarena_helpers`); no real shop asked. The GitLab helper was compared with the original in a real browser on a local members table (`ablation_r8_official`); no real GitLab page read |
| isolation | `process` and `container` are refused with this adapter: the tunnel knows one `/e/<token>` entry, a logged-in site at its own root needs its own |

## Work package 2b-offline (review r6 §5-§8)

Everything here runs without Docker, a WorkArena instance or a provider key. Each module starts with the question it
answers and the invariant it protects.

### WebArena, offline half (`webarena/`, review r6 §5, §6.3)

| module | what it does |
|---|---|
| `pin.ts`, `fetch.ts` | `config_files/test.raw.json` of web-arena-x/webarena@`dce04686…`, cached outside the repo (`$WM_ABLATION_CACHE` or `~/.cache/wm-ablation`), SHA-256 `7b50386f…` checked before anything is read or written: `npx tsx benchmarks/ablation/webarena/fetch.ts [--from <local copy>]` |
| `rawManifest.ts` | closed-schema parse (an unknown key or evaluator type stops), site split, template clusters by raw `intent_template` text |
| `compile.ts`, `attempt.ts` | placeholders resolved per lease, exactly as `scripts/generate_test_data.py`, against loopback endpoints (refusing ones for sites not deployed); public rows (text, start address, origins) and private eval rows (eval spec, answers, login state, template, digests) in separate files; `dependencies.jsonl` for all 812 tasks |
| `sitePool.ts`, `rejecting.ts` | `SitePool.acquire(owner, sites, revision, seed)`: all-or-nothing, one copy per attempt, every other site a distinct local 503 endpoint that records hits (missing_dependency), quarantine when a release cannot be proven; `DockerSitePool`: see "WebArena on real copies" |
| `official.ts`, `pyCompat.ts`, `nltkBridge.ts` | port of `evaluation_harness/evaluators.py` (string exact/must_include, url GOLD-in-PRED, program_html) and `reddit_get_post_url`; CPython `urlparse`/`parse_qs`/`html.unescape`/`str()` reproduced; NLTK `word_tokenize` from the pinned Python venv; fuzzy_match → `pending_versioned_rejudge`; anything not computable → `unavailable`, never 0 |
| `judge.ts`, `postmill.ts` | dual track: business judgement first and independent, official score only on a frozen copy of the sealed end state; rules for #27, #399, #595 and #66; in a live run they judge the state read from the copy's database |

Counts measured on the pinned file (tests reproduce them): 812 tasks, 764 single-site + 48 multi-site; `sites ==
["reddit"]` 106 tasks, 26 template texts (21 numeric ids), all require login, 96 start at the root and 10 keep their
path; 11 string, 37 HTML, 58 URL+HTML; 50 dynamic target URLs (#600-649); 118 fuzzy_match (36 "N/A", 82 lists with 145
references; Postmill: #723, #726); 241 template texts vs 190 numeric ids overall, cluster sizes 1-7: 75, 19, 16, 16,
105, 8, 2; 7 tasks have `reference_url: null` (program_html only). #66 is the only task whose reference answers name a
public host (`www.reddit.com`): recorded in its eval row, the gold standard is not changed.

The real-NLTK check is
`WM_NLTK_PYTHON=<venv python> NLTK_DATA=<dir> npx tsx --test benchmarks/ablation/test/ablation_webarena_official.test.ts` (skipped when
unset; passed here against NLTK 3.10.4).

### WorkArena, offline half (`workarena/`, review r6 §7.1)

`adapters/workarena.ts` is still a stub. What it needs, in order: (1) access to a ServiceNow instance under the
benchmark's licence: the instances are given out through the gated dataset `ServiceNow/WorkArena-Instances` on Hugging
Face, whose terms the owner has to accept and be approved for; (2) the Python side of the bridge of `contract.ts`
(`reset / observe / step / finish / close`) in the isolated venv, where one BrowserGym environment step carries one
Waymark atomic action on a borrowed page (`attachBorrowedPage`); (3) `lease()`, `restore()` and `seal()` on that bridge,
with the task's own setup, validator and teardown, and a teardown that cannot be confirmed quarantining the instance;
(4) the validator's verdict brought into the verifier process as recorded evidence, as WebArena's official score is;
(5) the acceptance runs of review r6 §7.1 A2 (same seed twice gives the same start, a cheat fails, a killed episode
leaves nothing). Nothing of it can be built against a stand-in without guessing the instance's behaviour.


- `export_l1.py` is the review's export, run in an isolated venv holding exactly WorkArena `e885130` and BrowserGym
  `2706238` (commits read from pip's `direct_url.json`) with Playwright 1.44.0; it imports the packages and calls
  `make_env_args_list_from_workarena_curriculum` and `get_all_tasks_agents` only (HF offline, `SNOW_*` refused, no
  instance). The packages imported without an instance, so the mapping is from the official code, not derived
  statically. `browsergym-experiments` 2706238 imports `pandas` without declaring it; it was added to the venv (listed
  in the meta). Re-export is byte-identical.
- `l1-curriculum.v1.jsonl` (330 rows: task_id, position, official_seed, order, occurrence, max_steps 15, multi_tab
  false; SHA-256 `e38154ae…`) and `.meta.json` (commits, packages, Python 3.12.10 / NumPy 2.5.5 / Playwright 1.44.0,
  counts, task order, categories). 33 types × 10, 330 distinct (type, seed) pairs, 273 distinct seed values.
- `curriculum.ts`: accepted whole or refused; `seedMapping(task, position)` is a lookup. `legacyRandom.ts` re-derives
  the seeds without NumPy (MT19937 + legacy masked randint; first group 102, 435, 860, 270, 106, 71, 700, 20, 614, 121).
- `contract.ts`: reset / observe / step / finish / close; one reset with the official seed; act, navigate, explicit
  wait and the answer message are one environment step each, reads are none; atomic budget and the 15-step limit both
  checked before a call; suffix stopped on terminated / truncated / a second page; one op_id one step; nothing sent
  after the environment ended; finish and close once; an unconfirmed teardown quarantines the tenant. Tested against
  a fake bridge. Needs an authorised instance: the Python side of the bridge (BrowserGym env step with a Waymark atomic
  action, `attachBorrowedPage`) and the acceptance runs of review r6 §7.1 A2.

### Paired facts and tables 2-4 (`analysis/`, review r6 §7.2, §7.3; r3b common item 5)

`npx tsx benchmarks/ablation/analysis/cli.ts --run <run> --spec analysis.json --out <tables> [--families f.json]` reads
one snapshot, verifies it as publishable, publishes it, reads it back, verifies again, and only then builds facts
(`facts.ts`: one row per plan cell, every attempt's cost, sunk cost, gaps, back-references), pairs them (`pairing.ts`:
key study/release/benchmark/task/seed/rep/model, gap rows for not planned / not started / not sealed / duplicated / not
judgeable / integrity / infrastructure / initial-state drift / model drift / cost gap / reachability gap) and writes
tables 2, 3, 4 with their contrasts, `gaps.csv`, `cells.jsonl`, `index.json` and `analysis.binding.json`. Statistics
(`stats.ts`): Wilson; stratified whole-cluster bootstrap (template text / task type / family) with the share of draws
without a finite value; paired sign-flip permutation (exact enumeration, exact binomial, or Monte Carlo + 1); Holm with
undefined tests kept in the family; RNG `xoshiro128ss/sha256-seed/v1`. Unit costs only from a formal, closed, gap-free
group; zero successes → "spent X, 0 / N, no finite unit cost"; no saving rate unless a declared quality margin passes.
`analysis/recheck.ts <published dir> <tables dir>` re-checks independently (no import of `costs.ts`, `summarize.ts` or
the table code): per-cell costs from `recount.ts`, counts from raw rows, Wilson, source indices, totals, digests,
Markdown re-rendered from CSV. Table 4 takes family events as input.

### Company gateway, offline half (`gateway/`, `providers/gateway.ts`, review r6 §8)

Run config: `{"kind": "gateway", "model": "deepseek-flash", "config_env": "WM_GATEWAY_CONFIG"}`.
The route configuration (`gateway/config.ts`) is a file outside the repository; the base URL and the credential are
environment variables it names. Missing or refused configuration, an official provider host, a redirect, no
authorization record or an exhausted spend cap → zero upstream requests. The spend cap is a reservation ledger in the
config's `spend_ledger` directory (outside the repository), shared by every process of the route (2d; it was per
process). Every reply leaves a field record (`usage_map`: official path | gateway path | type/unit | value |
passthrough / renamed / derived / missing / contradictory / unrecognised | mapping version | priceable) in
`shards/w<i>/gateway/usage_map.jsonl`, sealed with the shard (2d; it was a file beside the run), joined to its ledger
row by `response_sha256`. Completed rows carry the ids of the route's `id_headers`; the first is the billing event id.
`gateway/reconcile.ts` keeps raw usage, the fixed reference price (off-peak: 10×3 + 90×150 + 3×600 = 15,330 nano-USD
for hit 10 / miss 90 / out 3), the official time-of-day reference and the company settlement apart; settlement stays
empty unless the bill closes. `gateway/probe.ts` and `gateway/RUNBOOK.md`: what to run on the gateway machine.

### Interface changes to existing modules

- `protocol.ts`: `BILLING_BINDINGS.gateway = { price_provider: 'deepseek', usage_schema: 'deepseek-chat/usage-v1' }`
  (PROTOCOL_SHA256 changes; the protocol id stays `wm-ablation-protocol/3`; a run started on bc201db would be refused
  on resume).
- `providers/types.ts`: `ModelProvider.kind` gains `'gateway'`.
- `config.ts`: the gateway provider config, its closed-list check, `gatewayPreflight` inside `preflight`, factory and
  manifest description.
- `adapters/webarena.ts`, `adapters/workarena.ts`: doc comments only.

### Upstream material

See the [source notices and licence texts](NOTICE.md).

The WebArena evaluator port follows web-arena-x/webarena@dce0468 (Apache License 2.0) and says so in `official.ts`; the
raw task list is downloaded, never committed. `export_l1.py` imports WorkArena and BrowserGym (Apache License 2.0,
ServiceNow) and copies none of their code. `webarena/pyHtmlEntities.json` is generated from CPython's `html` module
(PSF licence).

## Still deferred

What "What is live, what is missing" lists for WebArena; a WorkArena instance and its bridge; everything that needs a
provider key; the 30-family replay study (only its mechanism is here); a sourced holiday calendar for DeepSeek pricing; a
settlement reader that resolves `attribution_pending` events; the container launcher run and
`acceptance.ts --mode docker` (Docker day).
