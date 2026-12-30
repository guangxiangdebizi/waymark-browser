import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cpuUsage, memoryUsage } from 'node:process';
import type { EnvironmentLease, EnvironmentRecord, InitialWitness, Owner, Ref, TaskAdapter } from './adapters/types.js';
import type { EffectAuthority } from './authority.js';
import { loadCellStates, type AttemptEnded, type AttemptState, type CellSealed, type CellState } from './attempts.js';
import { canonicalJson, sha256 } from './canonical.js';
import { StaleEpochError } from './claims.js';
import { commitIndex, EXECUTION_FILES, indexRelPath, planRow, rangeOf, refOf, type AttemptIndex, type Declaration, type ExecutionFile, type Range } from './evidence.js';
import { NO_FAULTS, type Faults } from './faults.js';
import { JsonlAppender, ledgerPath, readRows, sealShard, type ShardLedger } from './ledger.js';
import type { CaptureRow } from './library.js';
import { pendingCells } from './plan.js';
import { Deadline } from './stepRunner.js';
import type { AttemptCounts, AttemptOutcome, AttemptTimings, DomCounts, PlanCell, TaskIssue } from './types.js';
import type { VerifierClient } from './verifier/client.js';

/**
 * Runs one worker shard: plan − sealed, in plan order. Each attempt: started (fsynced) → environment lease (restore,
 * prepare: issue and witness; a witness that differs from the run's frozen one stops the attempt before anything is
 * sent) → run with the issue only, under one attempt clock that the environment enforces too → business cutoff as soon
 * as the agent loop ends → converge accepted writes → seal (the environment retires the entry and writes its record) →
 * release → declaration → ended → the immutable attempt record (evidence.ts) → judged by the verifier process from that
 * record → cell sealed on the verdict and the record's digest. A crash anywhere leaves rows that the next start turns
 * into exactly one of: quarantine (with its own record) + fresh attempt, an attempt record for an ended attempt and its
 * verification, or sealing. A failed environment cleanup stops the session (review r6 §2.3).
 */

export interface AttemptResult {
  outcome: AttemptOutcome;
  stop_reason: string;
  done_status: string | null;
  answer: string | null;
  /** null when the runner threw: the rows say what happened. */
  counts: AttemptCounts | null;
  timings: AttemptTimings;
  setup_ms: number;
  dom?: DomCounts;
  /** Requests the navigation guard aborted (origins outside the task's site). */
  blocked_requests?: string[];
  /** Pages the attempt opened (their requests were all aborted) and downloads it started (review r6 §2.5/§2.6). */
  opened?: { pages: number; downloads: number };
  browser_witness?: Record<string, unknown>;
  executed?: CaptureRow['actions'];
  /** The page address when the agent loop ended. */
  final_url?: string | null;
  error?: string;
  /**
   * Review r7 §2.2: whether every page of the attempt was confirmed closed (browser runner). Review r8 §4.2: for an
   * isolated executor, whether its process or container was confirmed destroyed, and what was checked (evidence).
   */
  cleanup?: { clean: boolean; reason: string | null; evidence?: Record<string, unknown> };
}

/** What the scheduler hands a runner besides the issue: the attempt clock (shared with the environment) and the cutoff. */
export interface AttemptControl {
  /** Starts the attempt clock: the agent's deadline, which the environment enforces on its own as well. */
  startClock(budgetMs: number): Deadline;
  /** Business cutoff: called as soon as the agent loop ends, before the executor cleans anything up. */
  cutoff(reason: string): void;
}

export interface AttemptRunner {
  readonly name: string;
  /** Set when the runner could not clean up after an attempt: no further attempt is started (review r7 §2.2). */
  readonly quarantined?: string | null;
  run(cell: PlanCell, attempt: { attempt_id: string; n: number }, issue: TaskIssue, control: AttemptControl): Promise<AttemptResult>;
}

export interface SchedulerHooks { afterAttemptStarted?: (cell: PlanCell) => Promise<void> }

export interface ShardOptions {
  worker: number;
  sessionId: string;
  epoch: number;
  runId: string;
  maxAttemptsPerCell: number;
  timeBudgetMs: number;
  /** The witness each (task, seed position) must show, as frozen in the run record. */
  witnesses?: Map<string, Pick<InitialWitness, 'task_version' | 'initial_sha256'>>;
  /** Stop after this many cells were sealed in this invocation (for staged runs). */
  limit?: number;
  /** Write executed actions of attempts to this file (replay capture; values included, outside the ledger). */
  capturePath?: string;
  faults?: Faults;
  hooks?: SchedulerHooks;
  /** Claims a cell for this shard before its first attempt (run-wide claim registry). */
  claim?: (cell: PlanCell) => void;
  /** The session's effect authority (review r7 §2.1): business writes of every lease are registered and gated there. */
  authority?: EffectAuthority;
  /**
   * Review r8 §5 row 2 (批次外层停止条件): why the batch must stop (a halted gateway route: model drift, a billing bound
   * violated, a changed route, an unknown cost), checked before every attempt; no attempt starts while it says so.
   */
  halted?: () => string | null;
}

/** blocked: cells whose task this environment cannot run (a site is not deployed, ...): pending, never started. */
export interface ShardReport { sealed: number; attempts: number; quarantined: number; reverified: number; skipped: number; blocked?: number }

/**
 * One row per task that cannot run here (dependencies.jsonl, a sealed shard log): what is missing, and how many of this
 * shard's cells wait for it. Written once per reason; a later session with another reason writes a new row.
 */
export interface DependencyRow { type: 'task_blocked'; task_id: string; status: 'missing_dependency' | 'unsupported'; missing_sites: string[]; reasons: string[]; cells: number; at: string; session_id: string }

const zeroTimings = (): AttemptTimings => ({ wall_ms: 0, model_wait_ms: 0, backoff_ms: 0, tool_ms: 0 });
export const witnessKey = (taskId: string, position: number) => `${taskId}\0${position}`;

interface EnvironmentOutcome { result: AttemptResult; lease?: EnvironmentLease; sealed?: { ref: Ref; record: EnvironmentRecord }; /** The addresses of the lease (what a captured address is relative to). */ origins?: string[] }

/** Bytes [from, size) of a shard file, read without loading the whole file. */
function tail(path: string, from: number): Buffer {
  if (!existsSync(path)) return Buffer.alloc(0);
  const size = statSync(path).size, fd = openSync(path, 'r');
  try { const out = Buffer.alloc(Math.max(0, size - from)); readSync(fd, out, 0, out.length, from); return out; } finally { closeSync(fd); }
}

/** The range [from, from + bytes) of an execution file. */
function rangeAt(file: string, from: number, bytes: Buffer): Range {
  return { ...rangeOf(`${file}.jsonl`, bytes, 0), from, to: from + bytes.length };
}

export class ShardScheduler {
  private readonly capture?: JsonlAppender;
  private readonly faults: Faults;
  readonly report: ShardReport = { sealed: 0, attempts: 0, quarantined: 0, reverified: 0, skipped: 0 };

  constructor(private readonly ledger: ShardLedger, private readonly runner: AttemptRunner, private readonly verifier: VerifierClient, private readonly env: TaskAdapter, private readonly options: ShardOptions) {
    if (options.capturePath) this.capture = new JsonlAppender(options.capturePath);
    this.faults = options.faults ?? NO_FAULTS;
  }

  /** cells: this shard's cells; sealedElsewhere: cells sealed by any shard of the run (never claimed again). */
  async run(cells: PlanCell[], sealedElsewhere: ReadonlySet<string> = new Set()): Promise<ShardReport> {
    const states = loadCellStates(this.ledger);
    this.recordUnindexed(cells, states);
    const sealed = new Set([...states.values()].filter(s => s.sealed).map(s => s.cell));
    for (const cell of sealedElsewhere) sealed.add(cell);
    this.report.skipped = cells.length - pendingCells(cells, sealed).length;
    const runnable = this.withoutBlocked(pendingCells(cells, sealed));
    let sealedNow = 0, stale = false;
    try {
      for (const cell of runnable) {
        if (this.options.limit !== undefined && sealedNow >= this.options.limit) break;
        await this.runCell(cell, states.get(cell.key) ?? { cell: cell.key, attempts: [] });
        sealedNow++;
      }
    } catch (err) {
      stale = err instanceof StaleEpochError;
      throw err;
    } finally {
      this.capture?.close();
      if (!stale) {
        this.ledger.sync();
        try { sealShard(this.ledger.dir, this.ledger.fence); } catch (err) { if (!(err instanceof StaleEpochError)) throw err; }
      }
    }
    return this.report;
  }

  /**
   * Cells of tasks this environment cannot run stay in the plan and stay pending: they are not started, not counted as
   * failures and not dropped; the shard says which task waits for what.
   */
  private withoutBlocked(cells: PlanCell[]): PlanCell[] {
    const dependency = (id: string) => this.env.dependency?.(id) ?? null;
    const blocked = new Map<string, number>(), ready: PlanCell[] = [];
    for (const cell of cells) {
      const d = dependency(cell.coords.task_id);
      if (!d || d.status === 'ready') ready.push(cell); else blocked.set(cell.coords.task_id, (blocked.get(cell.coords.task_id) ?? 0) + 1);
    }
    if (!blocked.size) return ready;
    this.report.blocked = cells.length - ready.length;
    const identity = (r: Pick<DependencyRow, 'task_id' | 'status' | 'reasons' | 'cells'>) => canonicalJson([r.task_id, r.status, r.reasons, r.cells]);
    const said = new Set(readRows<DependencyRow>(ledgerPath(this.ledger.dir, 'dependencies')).rows.map(identity));
    for (const [task_id, n] of blocked) {
      const d = dependency(task_id)!, row: DependencyRow = { type: 'task_blocked', task_id, status: d.status as DependencyRow['status'], missing_sites: d.missing_sites, reasons: d.reasons, cells: n, at: new Date().toISOString(), session_id: this.options.sessionId };
      if (!said.has(identity(row))) this.ledger.write('dependencies', row);
    }
    return ready;
  }

  /**
   * After a crash: every attempt without a record gets one now. Open attempts are quarantined first. Their rows are the
   * shard files' tail after the last committed range, in attempt order (attempts of a shard never overlap).
   */
  private recordUnindexed(cells: PlanCell[], states: Map<string, CellState>): void {
    const missing = [...states.values()].flatMap(s => s.attempts).filter(a => !a.indexed).sort((a, b) => a.order - b.order);
    if (!missing.length) return;
    const ends = this.committedEnds();
    const plan = new Map(cells.map(c => [c.key, c]));
    for (const attempt of missing) {
      const existing = join(this.ledger.dir, indexRelPath(attempt.started.attempt_id));
      if (existsSync(existing)) { this.adopt(attempt, readFileSync(existing)); continue; }
      if (!attempt.ended && !attempt.quarantined) this.quarantine(attempt, 'started but never ended (process stopped): outcome unknown');
      const execution = {} as Record<ExecutionFile, Range>;
      for (const file of EXECUTION_FILES) {
        const path = ledgerPath(this.ledger.dir, file), from = ends[file], bytes = tail(path, from);
        // The attempt's rows: the longest prefix of the tail that names this attempt.
        let to = 0;
        for (const line of bytes.toString('utf8').split('\n').slice(0, -1)) {
          let row: { attempt_id?: string } = {};
          try { row = JSON.parse(line); } catch { /* a torn row of the crashed attempt */ }
          if (row.attempt_id !== undefined && row.attempt_id !== attempt.started.attempt_id) break;
          to += Buffer.byteLength(line) + 1;
        }
        execution[file] = rangeAt(file, from, bytes.subarray(0, to));
        ends[file] = from + to;
      }
      const cell = plan.get(attempt.started.cell);
      const envPath = join(this.ledger.dir, 'env', `${attempt.started.attempt_id}.json`), declPath = join(this.ledger.dir, 'evidence', `${attempt.started.attempt_id}.json`);
      this.commit(attempt, cell, {
        declaration: attempt.ended?.evidence && existsSync(declPath) ? refOf(attempt.ended.evidence.file, readFileSync(declPath)) : null,
        env_record: existsSync(envPath) ? refOf(`env/${attempt.started.attempt_id}.json`, readFileSync(envPath)) : null,
        execution
      });
    }
  }

  /** Where the committed attempt records' ranges end, per execution file. */
  private committedEnds(): Record<ExecutionFile, number> {
    const ends = Object.fromEntries(EXECUTION_FILES.map(f => [f, 0])) as Record<ExecutionFile, number>;
    const dir = join(this.ledger.dir, 'attempt_index');
    for (const name of existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.json')) : []) {
      const index = JSON.parse(readFileSync(join(dir, name), 'utf8')) as AttemptIndex;
      for (const file of EXECUTION_FILES) ends[file] = Math.max(ends[file], index.execution[file].to);
    }
    return ends;
  }

  /** A record committed just before a crash, without its attempt_indexed row: kept if it is this attempt's, as it was. */
  private adopt(attempt: AttemptState, bytes: Buffer): void {
    const index = JSON.parse(bytes.toString('utf8')) as AttemptIndex;
    if (canonicalJson(index.started) !== canonicalJson(attempt.started) || canonicalJson(index.ended) !== canonicalJson(attempt.ended ?? null)) throw new Error(`attempt record of ${attempt.started.attempt_id} does not match its rows; inspect by hand`);
    attempt.indexed = { type: 'attempt_indexed', attempt_id: attempt.started.attempt_id, cell: attempt.started.cell, at: new Date().toISOString(), index: indexRelPath(attempt.started.attempt_id), index_sha256: sha256(bytes) };
    this.ledger.write('attempts', attempt.indexed, true);
  }

  private commit(attempt: AttemptState, cell: PlanCell | undefined, parts: Pick<AttemptIndex, 'declaration' | 'env_record' | 'execution'>): void {
    const s = attempt.started;
    const index: AttemptIndex = {
      schema: 'wm-ablation-attempt-index/1', owner: { run_id: s.run_id, cell: s.cell, attempt_id: s.attempt_id, worker: s.worker, session_id: s.session_id, epoch: s.epoch },
      plan_row: cell ? planRow(cell) : { key: s.cell, order: -1, block: '', coords_sha256: '' }, executor: s.executor,
      started: s, ended: attempt.ended ?? null, quarantined: attempt.quarantined ?? null, ...parts
    };
    this.ledger.fence('attempt record');
    const { path, sha256: digest } = commitIndex(this.ledger.dir, index);
    this.faults.at('index.committed');
    attempt.indexed = { type: 'attempt_indexed', attempt_id: s.attempt_id, cell: s.cell, at: new Date().toISOString(), index: path, index_sha256: digest };
    this.ledger.write('attempts', attempt.indexed, true);
  }

  private async runCell(cell: PlanCell, state: CellState): Promise<void> {
    this.options.claim?.(cell);
    const live = () => state.attempts.filter(a => !a.quarantined);
    const last = live().at(-1);
    if (last?.ended && !last.verdict) { await this.verify(last); this.report.reverified++; }
    for (;;) {
      const current = live().at(-1);
      // Review r7 §2.2: evidence that did not hold together (integrity) is sticky: the cell is sealed on that verdict and
      // never tried again, so a later success cannot wash the first fault away nor get a second write right.
      if (current?.verdict && (current.verdict.verifiable || current.verdict.integrity || state.attempts.length >= this.options.maxAttemptsPerCell)) return this.seal(cell, state, current);
      if (state.attempts.length >= this.options.maxAttemptsPerCell) {
        // Every attempt was quarantined: the verifier judges the last one not judgeable, so the cell is counted once.
        const final = state.attempts.at(-1)!;
        if (!final.verdict) await this.verify(final);
        return this.seal(cell, state, final);
      }
      state.attempts.push(await this.attempt(cell, state.attempts.length + 1));
    }
  }

  private quarantine(attempt: AttemptState, reason: string): void {
    attempt.quarantined = { type: 'attempt_quarantined', attempt_id: attempt.started.attempt_id, cell: attempt.started.cell, at: new Date().toISOString(), reason, counted_as: 'failure' };
    this.ledger.write('attempts', attempt.quarantined, true);
    this.report.quarantined++;
  }

  /** Review r6 §2.4 / §5: a restored environment that does not show the run's frozen witness stops before anything is sent. */
  private checkWitness(cell: PlanCell, witness: InitialWitness): void {
    const expected = this.options.witnesses?.get(witnessKey(cell.coords.task_id, cell.coords.seed_position));
    if (this.env.release !== cell.coords.release) throw new Error(`environment release ${this.env.release} is not the plan's ${cell.coords.release}`);
    if (witness.task_id !== cell.coords.task_id || witness.seed.position !== cell.coords.seed_position) throw new Error('the lease restored another task or seed position');
    if (expected && canonicalJson({ task_version: witness.task_version, initial_sha256: witness.initial_sha256 }) !== canonicalJson(expected)) throw new Error('the restored initial state or task version differs from the run\'s frozen witness');
  }

  /** The environment side of one attempt: lease, restore, prepare, witness gate, run, cutoff, converge, seal, release. */
  private async inEnvironment(cell: PlanCell, attempt: { attempt_id: string; n: number }, owner: Owner): Promise<EnvironmentOutcome> {
    let lease: EnvironmentLease | undefined, result: AttemptResult, origins: string[] = [];
    try {
      lease = await this.env.lease({ owner, task_id: cell.coords.task_id, seed_position: cell.coords.seed_position, fence: this.ledger.fence, authority: this.options.authority });
      await lease.restore();
      this.faults.at('env.restored');
      const prepared = await lease.prepare();
      this.checkWitness(cell, prepared.witness);
      origins = prepared.issue.allowedOrigins;
      const held = lease;
      result = await this.runner.run(cell, attempt, prepared.issue, {
        startClock: budgetMs => { const deadline = new Deadline(budgetMs); held.enforceDeadline(deadline.at); return deadline; },
        cutoff: reason => held.stopNewActions(reason)
      });
    } catch (err) {
      if (err instanceof StaleEpochError) { await lease?.release().catch(() => undefined); throw err; }
      result = { outcome: 'harness_error', stop_reason: 'runner threw', done_status: null, answer: null, counts: null, timings: zeroTimings(), setup_ms: 0, error: (err as Error).message?.slice(0, 300) };
    }
    if (!lease) return { result };
    try {
      lease.stopNewActions('attempt ended');
      await lease.settle();
      const sealed = await lease.seal({ final_url: result.final_url ?? null });
      this.faults.at('env.sealed');
      return { result, lease, sealed, origins };
    } catch (err) {
      // What went wrong first stays first: an environment that never opened cannot be sealed either.
      return { result: { ...result, outcome: 'harness_error', error: `${result.error ? `${result.error}; then ` : ''}environment seal failed: ${(err as Error).message}`.slice(0, 500) }, lease };
    } finally { await lease.release(); this.faults.at('env.released'); }
  }

  private async attempt(cell: PlanCell, n: number): Promise<AttemptState> {
    if (this.env.quarantined) throw new Error(`The environment is quarantined (${this.env.quarantined}); no further attempt in this session.`);
    if (this.runner.quarantined) throw new Error(`The executor is quarantined (${this.runner.quarantined}); no further attempt in this session.`);
    const halted = this.options.halted?.();
    if (halted) throw new Error(`The batch is halted (${halted}); no further attempt in this session.`);
    const attempt_id = randomUUID();
    const owner: Owner = { run_id: this.options.runId, cell: cell.key, attempt_id, worker: this.options.worker, session_id: this.options.sessionId, epoch: this.options.epoch };
    const offsets = this.ledger.offsets();
    const started = { type: 'attempt_started' as const, attempt_id, cell: cell.key, worker: this.options.worker, n, at: new Date().toISOString(), executor: this.runner.name, session_id: this.options.sessionId, run_id: this.options.runId, epoch: this.options.epoch };
    this.ledger.write('attempts', started, true);
    this.report.attempts++;
    this.faults.enter(cell.order, n);
    this.faults.at('attempt.started');
    await this.options.hooks?.afterAttemptStarted?.(cell);
    const cpu0 = cpuUsage();
    const { result, sealed, origins } = await this.inEnvironment(cell, { attempt_id, n }, owner);
    const declaration = this.ledger.writeEvidence(attempt_id, { schema: 'wm-ablation-declaration/1', attempt_id, cell: cell.key, answer: result.answer, browser_witness: result.browser_witness ?? null, ...(result.final_url !== undefined ? { final_url: result.final_url } : {}) } satisfies Declaration);
    this.faults.at('evidence.written');
    if (result.dom) this.ledger.write('observations', { type: 'dom', attempt_id, cell: cell.key, ...result.dom });
    if (result.blocked_requests?.length || result.opened?.pages || result.opened?.downloads) this.ledger.write('observations', { type: 'navigation_guard', attempt_id, cell: cell.key, blocked: result.blocked_requests?.length ?? 0, origins: [...new Set(result.blocked_requests ?? [])].slice(0, 10), pages_opened: result.opened?.pages ?? 0, downloads: result.opened?.downloads ?? 0 });
    const cpu = cpuUsage(cpu0);
    this.ledger.write('resources', { type: 'attempt', attempt_id, cell: cell.key, setup_ms: result.setup_ms, wall_ms: result.timings.wall_ms, cpu_user_us: cpu.user, cpu_system_us: cpu.system, rss_bytes: memoryUsage.rss() });
    const ended: AttemptEnded = {
      type: 'attempt_ended', attempt_id, cell: cell.key, at: new Date().toISOString(), outcome: result.outcome, stop_reason: result.stop_reason, done_status: result.done_status,
      evidence: declaration, env_record: sealed?.ref ?? null, counts: result.counts, timings: result.timings, setup_ms: result.setup_ms, error: result.error ?? null,
      ...(result.cleanup ? { cleanup: result.cleanup } : {})
    };
    this.ledger.sync();
    this.ledger.write('attempts', ended, true);
    this.faults.at('attempt.ended');
    const state: AttemptState = { started, ended, order: Number.MAX_SAFE_INTEGER };
    const execution = Object.fromEntries(EXECUTION_FILES.map(file => [file, rangeAt(file, offsets[file], tail(ledgerPath(this.ledger.dir, file), offsets[file]))])) as Record<ExecutionFile, Range>;
    this.commit(state, cell, { declaration: { path: declaration.file, bytes: declaration.bytes, sha256: declaration.sha256 }, env_record: sealed?.ref ?? null, execution });
    await this.verify(state);
    this.faults.at('verdict.written');
    if (this.capture && result.executed && state.verdict?.success) {
      const task = this.env.task(cell.coords.task_id);
      this.capture.append({ attempt_id, cell: cell.key, verdict_id: state.verdict.verdict_id, index_sha256: state.indexed!.index_sha256, task_id: task.id, intent: task.intent, start: task.start, origins, actions: result.executed });
    }
    return state;
  }

  /** The verifier is told the attempt and its record's digest; it reads the immutable record itself. */
  private async verify(attempt: AttemptState): Promise<void> {
    if (!attempt.indexed) throw new Error(`attempt ${attempt.started.attempt_id} has no committed record`);
    const reply = await this.verifier.verify(attempt.started.attempt_id, attempt.indexed.index_sha256);
    if (reply.error || !reply.verdict_id) throw new Error(`verifier failed: ${reply.error ?? 'no verdict'}`);
    attempt.verdict = { verdict_id: reply.verdict_id, attempt_id: attempt.started.attempt_id, cell: attempt.started.cell, success: reply.success, verifiable: reply.verifiable, business: reply.business, protocol: reply.protocol, official: null, conflict: null, at: '', verifier_version: this.verifier.version, index_sha256: attempt.indexed.index_sha256, integrity: reply.integrity === true, infrastructure: reply.infrastructure === true, reason: '', checks: [] };
  }

  private seal(cell: PlanCell, state: CellState, final: AttemptState): void {
    const v = final.verdict!;
    const sealed: CellSealed = { type: 'cell_sealed', cell: cell.key, attempt_id: final.started.attempt_id, verdict_id: v.verdict_id, index_sha256: v.index_sha256, success: v.success, verifiable: v.verifiable, business: v.business, protocol: v.protocol, attempts: state.attempts.length, at: new Date().toISOString() };
    this.ledger.sync();
    this.ledger.write('attempts', sealed, true);
    state.sealed = sealed;
    this.report.sealed++;
    this.faults.at('cell.sealed');
  }
}

