import type { Page } from 'playwright-core';
import type { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { runAgent, type AgentLimits } from './agent.js';
import { armById } from './arms.js';
import { agentActor, WaymarkBackend } from './backend.js';
import { NO_FAULTS, type Faults } from './faults.js';
import type { ShardLedger } from './ledger.js';
import type { LibraryView } from './library.js';
import type { ProviderMeter, RetryPolicy } from './meter.js';
import { DomObserver } from './observe.js';
import type { ModelProvider, Sampling } from './providers/types.js';
import { ScriptedProvider } from './providers/scripted.js';
import type { AttemptControl, AttemptResult, AttemptRunner } from './scheduler.js';
import { ATTEMPT_HEADER, OP_HEADER } from './adapters/types.js';
import { guardAttempt } from './navGuard.js';
import { SYSTEM_PROMPT } from './tools.js';
import { sha256 } from './canonical.js';
import { simulatePilot } from './webarena/simPilot.js';
import type { AttemptCounts, PlanCell, TaskIssue } from './types.js';

export interface AgentSettings { limits: AgentLimits; retry: RetryPolicy; sampling: Sampling }

/** What an executor may use: no adapter, no state; the task arrives as an issue (intent, start, allowed origins). */
export interface RunnerDeps {
  meter: ProviderMeter;
  ledger: ShardLedger;
  library: LibraryView;
  providerFor: (cell: PlanCell, attemptId: string) => ModelProvider;
  agent: AgentSettings;
  faults?: Faults;
}

/**
 * Closes the pages the attempt opened (popups, and the browser's own download page). A page that does not close within
 * two seconds (Edge's downloads hub can hang on close) is left open rather than stalling the run; it is not counted.
 */
export async function closeOtherPages(page: Page, keep: ReadonlySet<Page> = new Set()): Promise<number> {
  let closed = 0;
  for (const other of page.context().pages()) {
    if (other === page || keep.has(other)) continue;
    const done = await Promise.race([other.close().then(() => true, () => false), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000).unref())]);
    if (done) closed++;
  }
  return closed;
}

/** Browser state of the allowed origins as the page sees it right after the start page loaded. */
export interface BrowserWitness { cleared: string[]; cookies: number; local_storage: number; session_storage: number; indexed_db: number | null; cache_storage: number | null; tabs_closed_after: number }

/**
 * Protocol environment.browser_state: cookies, storage (local, session, IndexedDB, Cache Storage, service workers) and
 * the HTTP cache of the allowed origins are cleared through DevTools before the attempt; the start page then reports
 * what it can see (the witness).
 */
export async function clearBrowserState(page: Page, origins: readonly string[]): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('Network.clearBrowserCookies');
    await cdp.send('Network.clearBrowserCache');
    for (const origin of origins) await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' });
  } finally { await cdp.detach().catch(() => undefined); }
}

type BrowserState = Omit<BrowserWitness, 'cleared' | 'tabs_closed_after'>;

/**
 * What the browser holds for the task's origins, read on empty pages of the environment (one per origin, summed). The
 * tab's history is cleared afterwards, so the attempt starts as if the start page were the first.
 */
async function probeOrigins(page: Page, urls: readonly string[]): Promise<BrowserState> {
  const sum: BrowserState = { cookies: 0, local_storage: 0, session_storage: 0, indexed_db: 0, cache_storage: 0 };
  for (const url of urls) {
    await page.goto(url);
    const one = await probeBrowserState(page);
    for (const k of Object.keys(sum) as Array<keyof BrowserState>) sum[k] = one[k] === null || sum[k] === null ? null as never : sum[k]! + one[k]! as never;
  }
  return sum;
}

async function resetHistory(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try { await cdp.send('Page.resetNavigationHistory'); } finally { await cdp.detach().catch(() => undefined); }
}

async function probeBrowserState(page: Page): Promise<BrowserState> {
  return await page.evaluate(async () => {
    const idb = typeof indexedDB !== 'undefined' && 'databases' in indexedDB ? (await indexedDB.databases()).length : null;
    const cache = typeof caches !== 'undefined' ? (await caches.keys()).length : null;
    return { cookies: document.cookie ? document.cookie.split(';').length : 0, local_storage: localStorage.length, session_storage: sessionStorage.length, indexed_db: idb, cache_storage: cache };
  });
}

/**
 * Real executor: a cleared browser state and one fresh tab per attempt in an in-process Waymark BrowserRuntime.
 * Review r7 §2.2 (单独检查清场): after the attempt every page it opened, its own tab included, must be confirmed closed
 * against the pages that existed before the session's first attempt (not against the pages open when this attempt
 * began, which would keep a leftover of the previous one). A page that stays open quarantines the runner: no further
 * attempt in this session, and the attempt's end row says the cleanup was not clean (no formal table).
 */
export class BrowserAttemptRunner implements AttemptRunner {
  readonly name = 'browser';
  quarantined: string | null = null;
  private baseline?: Set<Page>;

  constructor(private readonly runtime: BrowserRuntime, private readonly deps: RunnerDeps) {}

  /** Closes what is left of an attempt and says whether every page of it is gone. */
  private async cleanup(page: Page, tabId: number, attemptId: string): Promise<{ clean: boolean; reason: string | null }> {
    await this.runtime.tabs('close', tabId).catch(() => undefined);
    const left = () => page.context().pages().filter(p => !p.isClosed() && !this.baseline!.has(p));
    if (left().length) await closeOtherPages(page, this.baseline);
    if (!page.isClosed()) await Promise.race([page.close().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 2000).unref())]);
    const still = left().length;
    if (!still) return { clean: true, reason: null };
    this.quarantined = `${still} page(s) of attempt ${attemptId} could not be closed; no further attempt in this session`;
    return { clean: false, reason: this.quarantined };
  }

  async run(cell: PlanCell, attempt: { attempt_id: string; n: number }, issue: TaskIssue, control: AttemptControl): Promise<AttemptResult> {
    if (this.quarantined) throw new Error(`the browser runner is quarantined (${this.quarantined})`);
    const arm = armById(cell.coords.arm), setupStarted = performance.now();
    const tab = await this.runtime.tabs('new', undefined, 'about:blank') as { id: number };
    const page = await this.runtime.getPage(tab.id);
    this.baseline ??= new Set(page.context().pages().filter(p => p !== page));
    const before = this.baseline;
    await clearBrowserState(page, issue.allowedOrigins);
    let op: string | null = null;
    const guard = await guardAttempt(page, issue.allowedOrigins, { attempt_id: attempt.attempt_id, op: () => op });
    let closed = 0, out: AttemptResult | undefined, cleanup: AttemptResult['cleanup'];
    try {
      // A real start page may store something by itself (a visit counter): there the state is read before it loads.
      const early = issue.witnessUrls?.length ? await probeOrigins(page, issue.witnessUrls) : null;
      const observer = await DomObserver.attach(page);
      await this.runtime.navigateAction(tab.id, 'url', issue.startUrl);
      if (early) await resetHistory(page);
      const seen = early ?? await probeBrowserState(page);
      // Review r6 §5: a browser state that is not empty stops the attempt before the first request.
      const left = Object.entries(seen).filter(([, n]) => n !== 0 && n !== null);
      if (left.length) throw new Error(`browser state not clean before the attempt (${left.map(([k, n]) => `${k} ${n}`).join(', ')}); nothing was sent`);
      await observer.markStart();
      const setup_ms = Math.round(performance.now() - setupStarted);
      const started = performance.now();
      const deadline = control.startClock(this.deps.agent.limits.timeBudgetMs);
      let result;
      try {
        result = await runAgent({
          arm, issue, provider: this.deps.providerFor(cell, attempt.attempt_id), meter: this.deps.meter, ledger: this.deps.ledger,
          backend: new WaymarkBackend(this.runtime, tab.id, page, agentActor(attempt.attempt_id), guard), library: this.deps.library,
          limits: this.deps.agent.limits, retry: this.deps.agent.retry, sampling: this.deps.agent.sampling,
          attempt: { attempt_id: attempt.attempt_id, cell: cell.key }, faults: this.deps.faults, deadline, onDispatch: id => { op = id; }
        });
      } finally {
        // Review r6 §2.3/§2.5: business writes stop as soon as the loop ends, before anything is cleaned up.
        control.cutoff('agent loop ended');
      }
      const wall_ms = Math.round(performance.now() - started), final_url = page.isClosed() ? null : page.url();
      const dom = await observer.cutoff();
      closed = await closeOtherPages(page, before);
      out = {
        outcome: result.outcome, stop_reason: result.stop_reason, done_status: result.done_status, answer: result.answer, counts: result.counts,
        timings: { wall_ms, model_wait_ms: Math.round(result.timings.model_wait_ms), backoff_ms: result.timings.backoff_ms, tool_ms: Math.round(result.timings.tool_ms) },
        setup_ms, dom, blocked_requests: guard.blocked(), opened: { pages: guard.pagesOpened(), downloads: guard.downloads() }, browser_witness: { cleared: [...issue.allowedOrigins], ...seen, tabs_closed_after: closed }, executed: result.executed, final_url
      };
    } finally {
      await guard.release();
      cleanup = await this.cleanup(page, tab.id, attempt.attempt_id);
    }
    return { ...out, cleanup };
  }
}

/**
 * Harness self-test executor: no browser and no model. It sends metered requests through the scripted provider, then
 * does the task the way a correct agent would over plain HTTP: it reads the pages it is issued (never the store) and
 * posts what the page scripts post. Every HTTP write is a call row and an atomic row, like a browser action; everything
 * it produces is labelled executor "sim" and provider "scripted".
 */
export class SimAttemptRunner implements AttemptRunner {
  readonly name = 'sim';

  constructor(private readonly deps: RunnerDeps, private readonly requestsPerAttempt = 2) {}

  async run(cell: PlanCell, attempt: { attempt_id: string; n: number }, issue: TaskIssue, control: AttemptControl): Promise<AttemptResult> {
    const provider = new ScriptedProvider({ decide: () => ({ text: 'self-test' }) }, { idPrefix: `sim-${attempt.attempt_id}` });
    const started = performance.now(), faults = this.deps.faults ?? NO_FAULTS;
    const deadline = control.startClock(this.deps.agent.limits.timeBudgetMs);
    const counts: AttemptCounts = { requests: 0, turns: 0, tool_calls: 0, refused_calls: 0, micro_actions: 0 };
    let modelWait = 0, lastRequest = '';
    for (let turn = 1; turn <= this.requestsPerAttempt; turn++) {
      const sent = await this.deps.meter.send(provider, { system: SYSTEM_PROMPT, transcript: [{ role: 'user', content: issue.intent }], tools: [], sampling: {} }, { attempt_id: attempt.attempt_id, cell: cell.key, turn, retry: 0, parent: null }, deadline);
      counts.requests++; counts.turns++; modelWait += sent.duration_ms; lastRequest = sent.request_id;
    }
    const base = { attempt_id: attempt.attempt_id, cell: cell.key };
    const record = (kind: string) => {
      const action_id = `${attempt.attempt_id}-sim-${counts.tool_calls + 1}`, op = `${attempt.attempt_id}:${counts.micro_actions + 1}`;
      this.deps.ledger.write('actions', { type: 'atomic', ...base, action_id, phase: 'dispatch', seq: counts.micro_actions + 1, op, step: 0, kind, target: 'http', at: new Date().toISOString() }, true);
      faults.at('atomic.dispatched');
      return (ok: boolean) => {
        this.deps.ledger.write('actions', { type: 'atomic', ...base, action_id, phase: 'result', step: 0, kind, action: ok ? 'ok' : 'error', assertion: 'none', continued: ok, code: ok ? null : 'HTTP', duration_ms: 0 });
        this.deps.ledger.write('actions', { type: 'call', ...base, action_id, turn: this.requestsPerAttempt, request_id: lastRequest, tool_call_id: action_id, index_in_reply: 0, tool: 'sim_http', args: { kind }, refused: false, planned_atomic: 1, dispatched_atomic: 1, ok, error_code: ok ? null : 'HTTP', started_at: new Date().toISOString(), duration_ms: 0 });
        counts.tool_calls++; counts.micro_actions++;
        faults.at('env.committed');
      };
    };
    let answer: string | null;
    let final_url: string | null = null;
    try {
      const done = await (cell.coords.benchmark === 'webarena' ? simulatePilot(issue, cell.coords.task_id, attempt.attempt_id, record) : simulateTask(issue, cell.coords.task_id, attempt.attempt_id, record).then(a => ({ answer: a, final_url: null })));
      answer = done.answer; final_url = done.final_url;
    } finally { control.cutoff('self-test done'); }
    // The self-test's done, recorded as a call row like the agent's, so termination can be checked against the rows.
    this.deps.ledger.write('actions', { type: 'call', ...base, action_id: `${attempt.attempt_id}-sim-done`, turn: this.requestsPerAttempt, request_id: lastRequest, tool_call_id: `${attempt.attempt_id}-sim-done`, index_in_reply: 0, tool: 'done', args: { status: 'completed', answer_length: answer?.length ?? null, answer_sha256: answer === null ? null : sha256(answer) }, refused: false, planned_atomic: 0, dispatched_atomic: 0, ok: true, error_code: null, started_at: new Date().toISOString(), duration_ms: 0 });
    counts.tool_calls++;
    faults.at('tool.done');
    return {
      outcome: 'done', stop_reason: 'done:completed', done_status: 'completed', answer, counts, setup_ms: 0,
      timings: { wall_ms: Math.round(performance.now() - started), model_wait_ms: modelWait, backoff_ms: 0, tool_ms: 0 }, final_url
    };
  }
}

/** What a correct agent does on the fixture, from the pages it can read (not from the store, not from the verifier). */
async function simulateTask(issue: TaskIssue, taskId: string, attemptId: string, record: (kind: string) => (ok: boolean) => void): Promise<string | null> {
  // The issue's start address is <origin>/e/<token>/<start>; every page of the lease lives under that prefix.
  const start = new URL(issue.startUrl), base = `${start.origin}${start.pathname.split('/').slice(0, 3).join('/')}`;
  const tag = { [ATTEMPT_HEADER]: attemptId };
  const get = (path: string) => fetch(`${base}${path}`, { headers: tag }).then(r => r.text());
  let ops = 0;
  const post = async (path: string, body: unknown) => {
    const done = record('click');
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...tag, [OP_HEADER]: `${attemptId}:${++ops}` }, body: JSON.stringify(body) });
    await res.text();
    done(res.ok);
  };
  // The form token the page carries goes back with the write, as the page script sends it (review r7 §2.4).
  const token = (html: string) => /name="form_token" value="([^"]*)"/.exec(html)?.[1] ?? '';
  if (taskId === 'form-onboarding') { const form_token = token(await get('/onboarding')); await post('/api/onboarding', { full_name: 'Ada Quist', email: 'ada.quist@example.test', department: 'Finance', start_date: '2027-01-11', confirm: true, form_token }); return null; }
  if (taskId === 'contact-edit') {
    const id = /href="[^"]*\/contacts\/([\w-]+)\/edit" aria-label="Edit Lena Ortiz, Porto"/.exec(await get('/contacts'))?.[1];
    const page = await get(`/contacts/${id}/edit`), email = /name="email" type="email" value="([^"]*)"/.exec(page)?.[1] ?? '';
    await post(`/api/contacts/${id}`, { phone: '+351 912 000 431', email, form_token: token(page) });
    return null;
  }
  const row = (await get('/orders')).split('</tr>').find(line => line.includes('Mika Tanaka') && line.includes('2026-11-03'));
  const order = row && /SO-\d+/.exec(row)?.[0];
  return order ? /TRK-[A-Z0-9]{4}-\d{4}/.exec(await get(`/orders/${order}`))?.[0] ?? null : null;
}
