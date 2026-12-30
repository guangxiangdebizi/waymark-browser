import { ABORT_CODES } from './aborts.js';
import { ATOMIC_SCHEMA, BATCH_MAX_STEPS } from './actionRules.js';
import { canonicalJson, sha256 } from './canonical.js';

/**
 * The experiment definition, frozen and versioned (review r5 §9.1 item 1; design decisions 1-4, final). Everything an
 * arm may see, do and be charged for is fixed here; the manifest records PROTOCOL_SHA256 and a resume or another shard
 * with a different protocol is refused. Code that enforces a rule names it in a comment; the README explains each.
 */

/** v4 (review r7): one effect authority, labelled and object-bound environment writes, response-stage CSP, latched aborts, billing events by the gateway's event id.
 * v5 (issues #146, #147): real site copies as an environment, the official score from a recorded evaluation, replay scripts with inputs and
 * their proof on held-out values, refs of the full tree from the runtime's own registry (it writes no attribute since #103). */
export const PROTOCOL_ID = 'wm-ablation-protocol/5';

export const ATOMIC_KINDS = ['click', 'fill', 'select', 'type', 'press', 'hover', 'scroll', 'navigate'] as const;
export { BATCH_MAX_STEPS };
/** SHA-256 of the atomic action schema rules (actionRules.ts), frozen in protocol l2. */
export const ATOMIC_SCHEMA_SHA256 = sha256(canonicalJson(ATOMIC_SCHEMA));

/**
 * Which price-table product a provider kind may be priced with, and which usage schema its rows follow (review r6
 * §2.2: frozen here, never decided by a model name that happens to match). A request of another pairing is
 * price_unresolved, and a run config that would need one is refused before the first request.
 */
export const BILLING_BINDINGS = Object.freeze({
  'openai-responses': { price_provider: 'openai', usage_schema: 'openai-responses/usage-v1' },
  'openai-chat': { price_provider: 'deepseek', usage_schema: 'deepseek-chat/usage-v1' },
  /** Company gateway to DeepSeek Flash (review r6 §8, decision 6): usage normalised to the official paths; the ledger
   *  cost is the official time-of-day reference price; fixed reference and company settlement are columns of
   *  gateway/reconcile.ts. */
  gateway: { price_provider: 'deepseek', usage_schema: 'deepseek-chat/usage-v1' },
  scripted: { price_provider: 'scripted', usage_schema: 'deepseek-chat/usage-v1' }
} as const);
export type ProviderKind = keyof typeof BILLING_BINDINGS;
export const PROVIDER_KINDS = Object.keys(BILLING_BINDINGS) as ProviderKind[];

export const PROTOCOL = Object.freeze({
  id: PROTOCOL_ID,
  feedback: {
    act_result: 'ok, code/error, expect report, the tab URL and title after the action; nothing else (no change list, no snapshot) in every arm (decision 1)',
    delta: 'only an explicit snapshot {since:"last"}; the observation row records that it was requested and which mode came back',
    conditional_read: 'only an explicit read {ifNoneMatch:"last"}; recorded the same way; the opportunity baseline is any earlier read of the attempt on the same document and range (review r7 §2.4)',
    automatic_feedback: 'not a factor of this protocol; a separate protocol must add it as its own factor'
  },
  actions: {
    act: 'one atomic action per call; fill takes one field (ref or direct target, and value) in every arm (decision 2)',
    fields: 'not a parameter of any tool or step; several fields are several steps of a batch or replay',
    batch: `1 to ${BATCH_MAX_STEPS} steps, each validated with the same schema as act, plus wait {ms} and navigate {url}; expect only on act kinds`,
    replay: 'action "list" or "run" (run needs name, and params with a string for every input the script lists; missing or unknown inputs are refused before anything is dispatched, a value is put into the steps as it is); library steps validated with the same schema at freeze, load and run; a script runs at most once per attempt (a second run is refused, REPLAY_ALREADY_RUN): the steps it dispatched stay done and are never redone by the replay path',
    normalisation: 'one function turns a validated step into the runtime act input, for act, batch and replay alike'
  },
  budget: {
    unit: 'one atomic action dispatched to the browser',
    atomic_kinds: ATOMIC_KINDS,
    free: ['snapshot', 'read', 'wait', 'done', 'replay list'],
    reservation: 'a call needing more units than are left is refused whole (0 dispatched) and ends the attempt (max_micro_actions)',
    accounting: 'one ledger row per atomic action before it is dispatched and one with its result; steps after a stop are recorded as not dispatched'
  },
  turns: {
    tool_calls_per_reply: 1,
    more_than_one: 'every call of that reply is refused (USAGE), nothing is dispatched, the request and its cost stay on the attempt, the loop continues',
    refused_call: 'counts as one failed tool call and zero atomic actions (decision 2)',
    incomplete_reply: 'tool calls of a reply that did not finish (length, filter, incomplete status) are not executed',
    malformed_reply: 'a reply with a tool call whose id is missing, empty or white space only (never trimmed), a duplicated id, another type, arguments that are not a complete JSON object, or a Chat finish reason that disagrees with its calls (tool_calls without a call, stop with calls) is a decode failure: not retried, nothing of it is dispatched (review r7 §5 row 2, r8 §4.1)'
  },
  outcome_semantics: {
    step: 'action result (ok or error code), assertion result (passed, failed, none) and continue = action ok and assertion not failed',
    call: 'ok when every step continued; the error code is the first stopping step\'s code (EXPECT_FAILED for an assertion)',
    same_for: 'a single act and a one-element batch give the same runtime input, result and error code',
    aborts: ABORT_CODES,
    abort_rule: 'checked by the harness around every step of act, batch and replay alike: DEADLINE before a step, after it is pre-registered for dispatch (not dispatched) or when it ends late, ABORT_DOWNLOAD / ABORT_NEW_PAGE after a step and again before the next one (pages and downloads are counted against the call start, so one that arrives late still stops the next step), ABORT_STALE_TARGET before a later step whose ref no longer names the node it named when the call began (or an untargeted step after the document changed unplanned); every step after an abort is recorded not dispatched'
  },
  waits: {
    reaction_pacing_ms: 0,
    batch_auto_jitter: 'none: batch and replay steps are dispatched one by one by the harness through the runtime act, navigate and wait entry points; src/browser/Batch.ts (Math.random jitter, runtime issue #153) is not on the path',
    explicit_wait: 'kept, capped by the deadline',
    page_ready: 'the runtime settle time (wait_policy.settle_ms)',
    deadline: 'one absolute deadline per attempt (limits.timeBudgetMs from the first request); the same clock is read after a request is pre-registered (expired: not sent), when its reply arrives (expired: cost kept, reply not acted on), before and after every atomic action (ended late: code DEADLINE, result not adopted); passed as the abort signal of each action, caps expect and wait timeouts. Not a hard real-time stop: an action already inside the runtime finishes its own step (runtime issue #154)'
  },
  navigation: {
    allowed: 'the origins the environment issues with the task',
    enforcement: 'navigate (tool and step) is refused before dispatch for any other origin; in the browser every request of a page other than the attempt page is aborted (popups, window.open, target=_blank), and every request of the attempt page to another origin is aborted, each redirect hop included (DevTools Fetch at the request stage); allowed requests carry the attempt and operation headers on every hop; every document, script and worker response gets a Content-Security-Policy connect-src of the allowed origins at the response stage, so WebSocket, fetch and EventSource of pages, popups and workers to another origin are refused by the browser (review r7 §2.4); blocked requests, CSP refusals of pages, pages opened and downloads are counted',
    not_covered: 'an already active service worker answering from its cache (registrations are cleared before each attempt), WebRTC, and the count of CSP refusals inside workers (refused, not counted); see README limitations'
  },
  /**
   * Issue #147: what a replay library is, and when figures of the replay arm may count. The library is an input of the
   * run (its digest, validity and the tasks it was learned or tried on are in the run record), never written during one.
   */
  replay_library: {
    learning: 'from three verified L2 successes at different instances of one task family, with the same steps; a field that differs is an input only when the instance\'s public input values explain it; anything else teaches nothing and is reported with its reason',
    proof: 'one ordinary L3 run on an instance with no value of any source: the script, given the values of the task text, does every browser action, stops nowhere, and the verifier that judged the sources finds a strict success; one failure withdraws the script',
    offered: 'scripts proven that way, and scripts nobody has tried (connectivity only); a script that failed is kept as evidence and never offered',
    admission: 'a cell of a replay arm enters formal figures only when every script offered is proven, none was learned or tried on its task, and none was learned on the benchmark it is measured on; other arms are not affected'
  },
  environment: {
    lease: 'one exclusive lease per attempt: restore, initial-state witness, task issue, stop new actions at cutoff, wait for write receipts, read-only seal, release',
    browser_state: 'cookies, storage and cache of the allowed origins cleared before every attempt and checked empty (witness); tabs opened by the attempt are closed',
    seed_position: 'index of the initial state (decision 7); the adapter maps it to the official seed; the fixture has exactly one (position 0)',
    writes: 'every write carries the attempt and an operation key (unlabelled: refused 428) and the form token of one object inside the task write scope (other object 409, outside the scope 403); one operation key commits at most once (same payload: replayed receipt; different: 409); a replay step reuses the operation key of an identical earlier step of the attempt (review r7 §2.2)',
    journal: 'the whole environment journal of a shard is a sealed run input: one entry and one clean release per lease, receipts equal to the environment record; a successor closes a dangling lease after probing it (review r7 §2.5), and probes one that was released unclean again before it starts',
    real_sites: {
      copies: 'every attempt gets fresh containers of the locked image ids on loopback ports, never pulled, restarted or shared; all sites of a task or none; removed with the attempt, and by the next session when this one was killed',
      witness: 'the site lock holds the image ids and the digest of each task\'s initial state from two fresh copies; a copy that differs gets no attempt',
      entry: 'the environment logs in and keeps the session: labelled requests of the attempt get it, unlabelled ones are anonymous, another attempt\'s are refused; the executor never sees an account',
      writes: 'admitted, labelled and registered as above, one at a time; committed only when the site\'s own change log shows a row, no_effect when it answered and nothing changed, unconfirmed (not judgeable) when nobody can tell; every change of the end state must belong to a receipt',
      missing: 'a task whose sites, business rule or locked initial state are missing stays in the plan, unstarted, and is reported as a missing dependency, never as a failure'
    }
  },
  /** Review r7 §2.1: one authority per shard answers "may this effect happen now" for provider sends and environment writes. */
  effects: {
    authority: 'registration (op key, epoch), then the epoch is checked, then a go marker, then the effect, then its fate; a registration of an epoch that is no longer current gets fate not_sent (send) or abandoned (write) and the effect never starts',
    handover: 'a successor parks every open effect of the shard; parked without a go marker proves nothing left; parked with one is an unknown effect, never resent automatically',
    integrity: 'an integrity verdict of the first verification is sealed and sticky; a re-run or re-ask never replaces it',
    cleanup: 'a cell whose page cleanup failed quarantines the worker; no next cell runs on it'
  },
  termination: ['done', 'model_stopped', 'max_turns', 'max_tool_calls', 'max_micro_actions', 'time_budget', 'provider_error', 'harness_error'],
  outcomes: {
    business: 'success | failure | not_judgeable, from the sealed end state, the initial-state witness and the write receipts (decision 4)',
    protocol: 'completed when the model called done with status completed',
    official: 'the pinned official evaluator, run on containers made from the sealed end state after their state read back equal, by a process of its own that writes down every page and site answer; the verifier runs it again on those answers with the attempt\'s final answer, strictly in order; what a rebuilt page cannot show, or a step that failed, is unavailable with its reason, never 0; never part of the business outcome',
    conflict: 'business and protocol disagree (e.g. correct end state without done)',
    strict_success: 'business success and protocol completed',
    denominator: 'every sealed cell; not judgeable stays in the denominator'
  },
  billing: {
    bindings: BILLING_BINDINGS,
    counts: 'three counts kept apart: transmissions that carried valid usage, confirmed billing events that were priced, billing events allocated to a cell',
    events: 'a billing event is named by the gateway billing event id (response header) when there is one, else (provider, requested model, response id); an event of one request is priced once; an event with several requests is attribution_pending (conflict when fields differ), never priced first come first served (review r7 §2.3)',
    not_sent: 'zero cost only with a transport proof: authority fate not_sent, or parked before the go marker; otherwise unknown',
    inputs: 'price table and plan are read once per session from the same bytes that are digested and frozen into the run directory',
    arithmetic: 'integers only: rates parsed as decimals into nano-currency per token, sums in bigint',
    time: 'the provider timestamp when it lies in the request window, else the request window only when every rate boundary inside it gives the same rate'
  },
  /**
   * Review r6 §3: what L2 is, frozen. L2 is a harness-orchestrated single-turn multi-step tool: the model sends up to
   * batch_max steps in one call and the harness dispatches them one at a time through the runtime's act / navigate /
   * wait entry points. It is not the product batch (src/browser/Batch.ts); a product-native batch arm is a separate
   * protocol, blocked on runtime issues #153 (jitter) and #154 (hard stop).
   */
  l2: {
    definition: 'harness-orchestrated single-turn multi-step tool, not the product Batch.ts',
    batch_executor: 'harness-serial-v2',
    feedback: 'explicit-only',
    changes_backend: 'runtime-default',
    pacing: 'zero',
    atomic_schema_sha: ATOMIC_SCHEMA_SHA256,
    batch_max: BATCH_MAX_STEPS,
    waits: 'a wait step (and the wait tool) is one wait row with requested_ms, actual_ms, cancelled (cut by the deadline) and the step index; never an atomic action, never split into micro-actions',
    product_native: 'separate protocol, blocked on runtime issues #153 and #154'
  },
  full_ax: {
    frames: 'main frame and every same-process child frame (up to 10), as the compact snapshot can reach them',
    trimming: 'names to 180 characters, values to 60, password values hidden, generic/none/presentation nodes without a name dropped',
    refs: 'the compact snapshot taken in the same call allocates the refs; the observation row records the compact ref set, the refs shown, whether the document stayed the same and whether every ref still sits on the DOM node it was given to, whether every ref has the same role, accessible name, state and target in both captures (semantic_changed_refs) and whether the document version moved between them (any DOM change, counted from before the snapshot to after the tree; review r8 §1); refs are read from the runtime\'s registry in the document\'s isolated world; a change between the captures re-takes both once, a gap after that marks the observation not comparable'
  }
});

export const PROTOCOL_SHA256 = sha256(canonicalJson(PROTOCOL));
