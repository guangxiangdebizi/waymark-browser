import { ATTEMPT_HEADER, OP_HEADER } from '../adapters/types.js';
import { taskMessage } from '../agent.js';
import { armById } from '../arms.js';
import type { MeteredFailure } from '../meter.js';
import type { ModelProvider, ToolCall, TranscriptItem } from '../providers/types.js';
import type { AttemptControl, AttemptResult, AttemptRunner } from '../scheduler.js';
import type { RunnerDeps } from '../runners.js';
import type { Deadline } from '../stepRunner.js';
import { SYSTEM_PROMPT, toolsFor } from '../tools.js';
import type { AttemptCounts, PlanCell, TaskIssue } from '../types.js';
import { FrameChannel } from './frames.js';
import type { Backend, ExecutorHandle, Launcher } from './launch.js';
import { FORBIDDEN_ENV_NAME } from './launch.js';
import { classifySitePath, ProtocolViolation, rowProblem, SITE_RESPONSE_HEADERS, type Message } from './schema.js';

/**
 * The trusted side of one isolated attempt (review r7 §4 item 1-2). Question: can the agent loop and the browser run
 * somewhere that holds no answer, no credential and no authority, while every effect that matters still passes through
 * the coordinator? Invariants:
 * - The coordinator owns the clock (control.startClock), the model requests (its own transcript, the fixed template:
 *   system prompt, the arm's tools, sampling, retry policy and budget; the provider and its credentials never leave this
 *   process), the ledger (rows are checked against a closed list and stamped with attempt and cell; a call row must
 *   name a request this coordinator made; dispatch sequence numbers go up by one), and the only way to the site (paths
 *   under the issued entry on the issued origin; a write must carry the operation of an action whose dispatch row has
 *   already arrived; the attempt header is stamped here).
 * - The executor gets the public issue only. It cannot name a URL, file, command, model or another attempt.
 * - Cutoff is called as soon as the executor reports the end of its loop, dies, breaks the protocol or overruns the
 *   deadline plus a grace period; then the executor is destroyed and its destruction confirmed. A destruction that is not
 *   confirmed quarantines this runner (no further attempt), like a failed environment cleanup.
 * - A protocol violation ends the attempt as harness_error (an infrastructure failure, never a model failure); a
 *   refused site request (a path outside the entry, a write without a dispatched operation) is answered with an HTTP
 *   error and recorded. Both are written to the attempt's rows (observation type "isolation").
 */

export interface IsolationOptions {
  launcher: Launcher;
  backend: Backend;
  waitPolicy: { settle_ms: number; pacing: 'zero'; typing_tier: string };
  /** How long the executor may take to say hello and to report ready (ms). */
  startMs?: number;
  /** How long past the attempt deadline before the executor is killed (ms). */
  graceMs?: number;
  /** Row fields accepted besides the closed list (fields the agent loop adds later). */
  extraRowKeys?: readonly string[];
  /** Test seam: runs after each message from the executor has been handled. */
  afterMessage?: (message: Message, handle: ExecutorHandle) => void | Promise<void>;
  /** Where the executor's stderr goes (diagnostics only). */
  stderr?: (text: string) => void;
}

interface LeaseView { origin: string; entry: string; startPath: string }

/** The lease address the environment issued: origin and entry prefix (/e/<token>), and the start path under it. */
export function leaseOf(issue: TaskIssue): LeaseView {
  const url = new URL(issue.startUrl);
  const entry = /^\/e\/[0-9a-f]{8,64}/.exec(url.pathname)?.[0];
  if (!entry) throw new Error('the issued start address has no lease entry prefix (/e/<token>)');
  if (issue.allowedOrigins.length !== 1 || issue.allowedOrigins[0] !== url.origin) throw new Error('an isolated attempt has exactly one allowed origin: the lease\'s');
  return { origin: url.origin, entry, startPath: `${url.pathname}${url.search}` };
}

export class IsolatedAttemptRunner implements AttemptRunner {
  readonly name: string;
  private reason: string | null = null;

  constructor(private readonly deps: RunnerDeps, private readonly options: IsolationOptions) {
    this.name = options.backend === 'browser' ? 'browser' : 'sim';
  }

  /** Why no further attempt may run in this session (an executor whose destruction was not confirmed), if so. */
  get quarantined(): string | null { return this.reason; }

  async run(cell: PlanCell, attempt: { attempt_id: string; n: number }, issue: TaskIssue, control: AttemptControl): Promise<AttemptResult> {
    if (this.reason) throw new Error(`the isolated executor is quarantined (${this.reason}); no further attempt in this session`);
    const lease = leaseOf(issue);
    const handle = await this.options.launcher.launch({ attempt_id: attempt.attempt_id, backend: this.options.backend });
    const session = new AttemptSession(this.deps, this.options, cell, attempt.attempt_id, issue, lease, control, handle);
    let disposal: Awaited<ReturnType<ExecutorHandle['dispose']>> | null = null;
    const dispose = async () => {
      disposal = await handle.dispose();
      const problem = session.cleanupProblem ?? (disposal.clean ? null : `not confirmed destroyed: ${disposal.reason ?? 'unknown'}`);
      if (problem) this.reason = `executor of attempt ${attempt.attempt_id}: ${problem}`;
      return problem;
    };
    let result: AttemptResult;
    try { result = await session.run(); } catch (err) { if (!disposal) await dispose(); throw err; }
    // Review r8 §4.2: the destruction of this attempt's executor is part of its own evidence (attempt_ended.cleanup).
    const problem = await dispose();
    const d = disposal as Awaited<ReturnType<ExecutorHandle['dispose']>> | null;
    return { ...result, cleanup: { clean: problem === null, reason: problem, ...(d?.evidence ? { evidence: d.evidence } : {}) } };
  }
}

/** The executor's lifecycle messages, in the only order they may come. */
const STAGES = ['hello', 'attempt.ready', 'attempt.result', 'attempt.closed'] as const;
type Stage = typeof STAGES[number];

class AttemptSession {
  private readonly channel: FrameChannel;
  private readonly arm;
  private readonly provider: ModelProvider;
  private readonly transcript: TranscriptItem[];
  private lastCalls: ToolCall[] = [];
  private answered = new Set<string>();
  private readonly issuedRequests = new Set<string>();
  private readonly knownOps = new Set<string>();
  private lastSeq = 0;
  private turn = 0;
  private turnBusy = false;
  private deadline: Deadline | null = null;
  private readonly started = performance.now();
  private setupMs = 0;
  private readonly tally = { requests: 0, turns: 0, modelWait: 0, backoff: 0, calls: 0, refused: 0, dispatches: 0 };
  private readonly refusals: string[] = [];
  private readonly violations: string[] = [];
  private failure: string | null = null;
  /** The loop ended normally but its cleanup was not confirmed (the runner quarantines itself). */
  cleanupProblem: string | null = null;
  private cut = false;
  private result: Message | null = null;
  private closed: Message | null = null;
  private readonly inbox = new Map<Stage, Message>();
  private readonly waiters = new Map<Stage, (m: Message) => void>();
  private failed!: (reason: string) => void;
  private readonly failedP: Promise<string>;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: RunnerDeps, private readonly options: IsolationOptions, private readonly cell: PlanCell, private readonly attemptId: string, private readonly issue: TaskIssue, private readonly lease: LeaseView, private readonly control: AttemptControl, private readonly handle: ExecutorHandle) {
    this.arm = armById(cell.coords.arm);
    this.provider = deps.providerFor(cell, attemptId);
    this.transcript = [{ role: 'user', content: taskMessage(issue) }];
    this.failedP = new Promise(resolve => { this.failed = resolve; });
    handle.stderr.on('data', (chunk: Buffer) => this.options.stderr?.(chunk.toString('utf8')));
    this.channel = new FrameChannel(handle.stdout, handle.stdin, 'e2c', {
      message: m => { this.queue = this.queue.then(() => this.onMessage(m)).catch(err => this.fail(`coordinator: ${(err as Error).message}`)); },
      violation: err => this.violate(err),
      end: () => this.fail('the executor closed the channel before the attempt ended')
    });
    void handle.exited.then(code => this.fail(`the executor exited (${code}) before the attempt ended`));
  }

  private violate(err: ProtocolViolation): void {
    this.violations.push(`${err.code}: ${err.message}`.slice(0, 200));
    try { if (!this.channel.isClosed) this.channel.send({ type: 'error', re: null, code: err.code, message: err.message.slice(0, 300) }); } catch { /* the channel is gone */ }
    this.fail(`protocol violation (${err.code}): ${err.message}`);
  }

  private fail(reason: string): void {
    if (this.failure || this.inbox.has('attempt.closed')) return;
    if (this.inbox.has('attempt.result')) {
      // The loop's result stands; what is missing is the confirmation that the executor cleaned up.
      this.cleanupProblem ??= reason.slice(0, 280);
      this.handle.kill();
      this.failed(reason);
      return;
    }
    this.failure = reason.slice(0, 280);
    this.cutoff(`executor: ${this.failure}`);
    this.handle.kill();
    this.failed(this.failure);
  }

  private cutoff(reason: string): void {
    if (this.cut) return;
    this.cut = true;
    this.control.cutoff(reason);
  }

  private next(type: Stage, timeoutMs: number): Promise<Message> {
    const arrived = this.inbox.get(type);
    if (arrived) return Promise.resolve(arrived);
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      new Promise<Message>(resolve => { this.waiters.set(type, resolve); }),
      this.failedP.then(reason => { throw new Error(reason); }),
      new Promise<Message>((_, reject) => { timer = setTimeout(() => reject(new Error(`no ${type} from the executor within ${timeoutMs} ms`)), timeoutMs); })
    ]).finally(() => { if (timer) clearTimeout(timer); this.waiters.delete(type); });
  }

  /** A lifecycle message: only the next stage is accepted; it waits in the inbox until run() asks for it. */
  private arrive(m: Message): void {
    const stage = m.type as Stage, expected = STAGES[this.inbox.size];
    if (stage !== expected) throw new ProtocolViolation('order', `${m.type} where ${expected ?? 'nothing'} was expected`);
    this.inbox.set(stage, m);
    // Business cutoff as soon as the executor says its loop ended, before it cleans anything up.
    if (stage === 'attempt.result') this.cutoff('agent loop ended');
    this.waiters.get(stage)?.(m);
  }

  async run(): Promise<AttemptResult> {
    const startMs = this.options.startMs ?? 60_000;
    try {
      const hello = await this.next('hello', startMs);
      if (hello.backend !== this.options.backend) throw new ProtocolViolation('backend', `the executor runs ${String(hello.backend)}, this attempt needs ${this.options.backend}`);
      const secrets = (hello.env_keys as string[]).filter(k => FORBIDDEN_ENV_NAME.test(k));
      if (secrets.length) throw new ProtocolViolation('environment', `the executor's environment holds ${secrets.length} credential-like variable(s) (${secrets.slice(0, 3).join(', ')})`);
      const limits = this.deps.agent.limits;
      this.channel.send({
        type: 'attempt.issue', attempt_id: this.attemptId, task_id: this.issue.task_id, intent: this.issue.intent, start_path: this.lease.startPath, entry_prefix: this.lease.entry,
        arm: this.arm.id, backend: this.options.backend, limits: { maxTurns: limits.maxTurns, maxToolCalls: limits.maxToolCalls, maxMicroActions: limits.maxMicroActions, timeBudgetMs: limits.timeBudgetMs },
        wait_policy: { settle_ms: this.options.waitPolicy.settle_ms, pacing: this.options.waitPolicy.pacing, typing_tier: this.options.waitPolicy.typing_tier },
        library: this.arm.replay ? this.deps.library.list().map(entry => ({ name: entry.name, description: entry.description, steps: this.deps.library.steps(entry.name, this.arm) ?? [] })) : []
      });
      const ready = await this.next('attempt.ready', startMs);
      this.setupMs = Math.round(performance.now() - this.started);
      this.deadline = this.control.startClock(limits.timeBudgetMs);
      this.channel.send({ type: 'ack', re: ready.id, deadline_ms: limits.timeBudgetMs });
      const hard = limits.timeBudgetMs + (this.options.graceMs ?? 30_000);
      await this.next('attempt.result', hard);
      const closed = await this.next('attempt.closed', this.options.graceMs ?? 30_000);
      this.channel.send({ type: 'ack', re: closed.id });
    } catch (err) {
      if (err instanceof ProtocolViolation) this.violate(err); else this.fail((err as Error).message);
    }
    await this.queue.catch(() => undefined);
    this.cutoff('attempt ended');
    this.result = this.inbox.get('attempt.result') ?? null;
    this.closed = this.inbox.get('attempt.closed') ?? null;
    if (this.closed && !(this.closed.cleanup as { clean: boolean }).clean) this.cleanupProblem ??= `the executor reports an unconfirmed cleanup: ${String((this.closed.cleanup as { reason: string | null }).reason ?? '')}`.slice(0, 280);
    this.writeIsolationRow();
    return this.assemble();
  }

  private async onMessage(m: Message): Promise<void> {
    if (this.failure) return;
    try {
      if ((STAGES as readonly string[]).includes(m.type)) this.arrive(m);
      else if (m.type === 'ledger.rows') this.onRows(m);
      else if (m.type === 'model.turn') await this.onTurn(m);
      else if (m.type === 'site.request') await this.onSite(m);
    } catch (err) {
      if (err instanceof ProtocolViolation) return this.violate(err);
      throw err;
    }
    await this.options.afterMessage?.(m, this.handle);
  }

  private onRows(m: Message): void {
    const file = m.file as 'actions' | 'observations';
    for (const raw of m.rows as unknown[]) {
      const problem = rowProblem(file, raw, this.attemptId, this.options.extraRowKeys ?? ['args_sha256']);
      if (problem) throw new ProtocolViolation('row', problem);
      const row: Record<string, unknown> = { ...(raw as Record<string, unknown>), cell: this.cell.key };
      if (row.type === 'call') {
        if (!this.issuedRequests.has(String(row.request_id))) throw new ProtocolViolation('row', 'a call row names a request this coordinator did not make');
        this.tally.calls++;
        if (row.refused === true) this.tally.refused++;
      }
      if (row.type === 'atomic' && row.phase === 'dispatch') {
        if (row.seq !== this.lastSeq + 1) throw new ProtocolViolation('row', `dispatch seq ${String(row.seq)} after ${this.lastSeq}`);
        this.lastSeq++;
        this.tally.dispatches++;
        this.knownOps.add(typeof row.op === 'string' ? row.op : `${this.attemptId}:${this.lastSeq}`);
      }
      this.deps.ledger.write(file, row, m.durable === true);
    }
  }

  private async onTurn(m: Message): Promise<void> {
    if (this.turnBusy) throw new ProtocolViolation('order', 'a model turn while another is open');
    if (!this.deadline) throw new ProtocolViolation('order', 'a model turn before the attempt clock started');
    if (m.turn !== this.turn + 1) throw new ProtocolViolation('order', `model turn ${String(m.turn)} after ${this.turn}`);
    for (const item of m.items as Array<{ callId: string; name: string; content: string }>) {
      const call = this.lastCalls.find(c => c.id === item.callId);
      if (!call || call.name !== item.name || this.answered.has(item.callId)) throw new ProtocolViolation('transcript', 'a tool result that answers no open call of the last reply');
      this.answered.add(item.callId);
      this.transcript.push({ role: 'tool', callId: item.callId, name: item.name, content: item.content });
    }
    this.turn++;
    this.turnBusy = true;
    try {
      const sent = await this.deps.meter.sendWithRetry(this.provider, { system: SYSTEM_PROMPT, transcript: [...this.transcript], tools: toolsFor(this.arm), sampling: this.deps.agent.sampling }, { attempt_id: this.attemptId, cell: this.cell.key, turn: this.turn }, this.deps.agent.retry, this.deadline);
      this.tally.requests += sent.requests; this.tally.turns++; this.tally.modelWait += sent.waitedMs; this.tally.backoff += sent.backoffMs;
      this.issuedRequests.add(sent.request_id);
      const reply = sent.reply;
      if (!sent.late) {
        this.transcript.push({ role: 'assistant', text: reply.text, toolCalls: reply.toolCalls, providerState: reply.providerState });
        this.lastCalls = reply.toolCalls; this.answered = new Set();
      }
      this.channel.send({ type: 'model.reply', re: m.id, ok: true, requests: sent.requests, waited_ms: Math.round(sent.waitedMs), backoff_ms: Math.round(sent.backoffMs), request_id: sent.request_id, duration_ms: Math.round(sent.duration_ms), late: sent.late, reply: { text: reply.text, finish: reply.finish, tool_calls: reply.toolCalls.map(c => ({ id: c.id, name: c.name, arguments_text: c.argumentsText })) } });
    } catch (err) {
      const f = err as MeteredFailure;
      this.tally.requests += f.requests ?? 1; this.tally.modelWait += f.waitedMs ?? 0; this.tally.backoff += f.backoffMs ?? 0;
      this.channel.send({ type: 'model.reply', re: m.id, ok: false, requests: f.requests ?? 1, waited_ms: Math.round(f.waitedMs ?? 0), backoff_ms: Math.round(f.backoffMs ?? 0), failure: { kind: f.kind ?? 'network', message: String(f.message ?? 'error').slice(0, 300), retryable: Boolean(f.retryable) } });
    } finally { this.turnBusy = false; }
  }

  private refuse(m: Message, status: number, reason: string): void {
    this.refusals.push(`${String(m.method)} ${reason}`.slice(0, 200));
    this.channel.send({ type: 'site.response', re: m.id, status, headers: { 'content-type': 'text/plain' }, body_b64: Buffer.from(`refused by the coordinator: ${reason}`).toString('base64') });
  }

  private async onSite(m: Message): Promise<void> {
    const path = String(m.path), headers = m.headers as Record<string, string | undefined>;
    const where = classifySitePath(path, this.lease.entry);
    if (where === 'violation') throw new ProtocolViolation('site_path', 'a site path that is not a relative path');
    if (where === 'outside') return this.refuse(m, 410, 'path outside the issued entry');
    const op = headers['x-wm-op'];
    if (m.method === 'POST' && (!op || !this.knownOps.has(op))) return this.refuse(m, 403, 'a write without the operation of a dispatched action');
    const send: Record<string, string> = { [ATTEMPT_HEADER]: this.attemptId };
    if (op) send[OP_HEADER] = op;
    if (headers['content-type']) send['content-type'] = headers['content-type'];
    if (headers.accept) send.accept = headers.accept;
    let response: Response;
    try {
      response = await fetch(`${this.lease.origin}${path}`, { method: String(m.method), headers: send, body: m.body_b64 ? Buffer.from(String(m.body_b64), 'base64') : undefined, redirect: 'manual', signal: AbortSignal.timeout(30_000) });
    } catch { return this.refuse(m, 502, 'the lease did not answer'); }
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > 4 * 1024 * 1024) return this.refuse(m, 502, 'response larger than 4 MiB');
    const out: Record<string, string> = {};
    for (const name of SITE_RESPONSE_HEADERS) { const v = response.headers.get(name); if (v !== null && name !== 'location') out[name] = v.slice(0, 2048); }
    const location = response.headers.get('location');
    if (location !== null) {
      const target = new URL(location, `${this.lease.origin}${path}`);
      const rel = `${target.pathname}${target.search}`;
      if (target.origin === this.lease.origin && classifySitePath(rel, this.lease.entry) === 'inside') out.location = rel;
      else this.refusals.push(`redirect outside the issued entry dropped (${response.status})`);
    }
    this.channel.send({ type: 'site.response', re: m.id, status: response.status, headers: out, body_b64: body.toString('base64') });
  }

  private writeIsolationRow(): void {
    try {
      this.deps.ledger.write('observations', { type: 'isolation', attempt_id: this.attemptId, cell: this.cell.key, launcher: this.options.launcher.kind, backend: this.options.backend, refused: this.refusals.length, refusals: this.refusals.slice(0, 20), violations: this.violations.slice(0, 10), failure: this.failure });
    } catch { /* a stale session writes nothing; the scheduler reports it */ }
  }

  private assemble(): AttemptResult {
    const wall_ms = Math.round(performance.now() - this.started - this.setupMs);
    const coordinatorTimings = { wall_ms, model_wait_ms: Math.round(this.tally.modelWait), backoff_ms: Math.round(this.tally.backoff), tool_ms: 0 };
    const broken = (reason: string): AttemptResult => ({ outcome: 'harness_error', stop_reason: 'isolated executor failed', done_status: null, answer: null, counts: null, timings: coordinatorTimings, setup_ms: this.setupMs, error: reason.slice(0, 300) });
    if (this.failure || !this.result) return broken(this.failure ?? 'no attempt result');
    const r = this.result as Message & { outcome: AttemptResult['outcome']; stop_reason: string; done_status: string | null; answer: string | null; counts: AttemptCounts | null; timings: { tool_ms: number }; executed: AttemptResult['executed'] | null; error: string | null };
    const c = this.closed as (Message & { dom: AttemptResult['dom'] | null; blocked_requests: string[]; opened: { pages: number; downloads: number }; browser_witness: Record<string, unknown> | null; cleanup: { clean: boolean; reason: string | null } }) | null;
    if (r.counts) {
      const mine = { requests: this.tally.requests, turns: this.tally.turns, tool_calls: this.tally.calls, refused_calls: this.tally.refused, micro_actions: this.tally.dispatches };
      const differs = (Object.keys(mine) as Array<keyof typeof mine>).filter(k => r.counts![k] !== mine[k]);
      if (differs.length) return broken(`the executor's counts differ from what passed through the coordinator (${differs.join(', ')})`);
    }
    if (c && !c.cleanup.clean) this.refusals.push(`executor cleanup not confirmed: ${c.cleanup.reason ?? ''}`.slice(0, 200));
    return {
      outcome: r.outcome, stop_reason: r.stop_reason, done_status: r.done_status, answer: r.answer, counts: r.counts,
      timings: { ...coordinatorTimings, tool_ms: Math.round(r.timings.tool_ms) }, setup_ms: this.setupMs,
      ...(c?.dom ? { dom: c.dom } : {}), blocked_requests: [...(c?.blocked_requests ?? []), ...this.refusals.map(x => `isolation ${x}`)], opened: c?.opened ?? { pages: 0, downloads: 0 },
      ...(c?.browser_witness ? { browser_witness: c.browser_witness } : {}), ...(r.executed ? { executed: r.executed } : {}), ...(r.error ? { error: r.error } : {})
    };
  }
}
