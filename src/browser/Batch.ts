import { randomUUID } from 'node:crypto';
import type { AuditLog } from '../audit/AuditLog.js';
import { abortableSleep, controlChange, throwIfUserAborted } from '../core/abortRegistry.js';
import { currentActor } from '../audit/Actor.js';
import { callSignal } from '../core/callSignal.js';
import { deadlineError, deadlinePassed, untilDeadline, withDeadline, type DeadlineArgs, type Dispatched } from '../core/deadline.js';
import type { GuideShapeKind } from '../core/guideTypes.js';
import { WaymarkError, errorPayload, usage } from '../errors.js';
import type { ChallengeSummary, PointerButton, TypingCadenceOptions, TypingSpeedTier } from '../types.js';
import { rejectUnknown, unknownKeys } from './actions/actArgs.js';
import type { DialogNotice } from './dialogs/dialogTypes.js';
import { checkExpect, type ExpectReport, type ExpectSpec } from './Expect.js';
import type { fileWindowNotice } from './input/openedWindows.js';
import type { AppLink } from './session/appLinks.js';
import type { PasskeyNotice } from './input/passkeys.js';
import type { Outcome, OutcomeEvidence } from './outcome/outcomeLog.js';
import type { InputLock } from './session/inputMeter.js';
import type { DownloadNotice } from './session/PageDownloads.js';
import type { PageRef } from './PageRef.js';
import type { BatchPause } from './session/pauses.js';
import type { TargetQuery } from './perception/isolatedTarget.js';

export interface BatchStep {
  kind: 'scroll' | 'hover' | 'wait' | 'wait_jitter' | 'click' | 'fill' | 'type' | 'press' | 'select' | 'drag' | 'guide' | 'navigate' | 'snapshot' | 'read' | 'upload';
  shape?: GuideShapeKind;
  color?: string;
  ref?: string;
  selector?: string;
  text?: string;
  role?: string;
  name?: string;
  exact?: boolean;
  find?: TargetQuery;
  target?: TargetQuery;
  frame?: number;
  nth?: number;
  value?: string;
  key?: string;
  files?: string[];
  caret?: 'end' | 'start' | 'keep';
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  ms?: number;
  url?: string;
  fields?: Array<{ ref: string; value: string }>;
  to?: string | { x: number; y: number };
  from?: { x: number; y: number };
  offset?: { x: number; y: number };
  position?: { x: number; y: number };
  at?: { x: number; y: number };
  button?: PointerButton;
  dx?: number;
  dy?: number;
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
  expect?: ExpectSpec;
  onDialog?: 'accept' | 'dismiss';
  promptText?: string;
}

const STEP_KEYS = [
  'kind', 'shape', 'color', 'ref', 'selector', 'text', 'role', 'name', 'exact', 'find', 'target', 'frame', 'nth', 'value', 'key', 'files', 'caret',
  'direction', 'amount', 'ms', 'url', 'fields', 'to', 'from', 'offset', 'position', 'at', 'button', 'dx', 'dy', 'speed', 'typing', 'expect', 'onDialog', 'promptText'
] as const satisfies ReadonlyArray<keyof BatchStep>;

export function checkStepKeys(steps: readonly BatchStep[]): void {
  for (const [i, step] of steps.entries()) rejectUnknown(`step ${i}`, step, STEP_KEYS, 'page, dryRun and ifSnapshot belong to the whole batch. ');
}

/** A script saved before unknown arguments were refused still runs; what it carries in vain is named in the result. */
export function dropUnknownStepKeys(steps: readonly BatchStep[]): { steps: BatchStep[]; ignored: string[] } {
  const ignored: string[] = [];
  const clean = steps.map((step, i) => {
    const copy = structuredClone(step) as unknown as Record<string, unknown>;
    for (const path of unknownKeys(step, STEP_KEYS)) {
      const [outer, inner] = path.split('.');
      if (inner === undefined) delete copy[outer]; else delete (copy[outer] as Record<string, unknown>)[inner];
      ignored.push(`step ${i}: ${path}`);
    }
    return copy as unknown as BatchStep;
  });
  return { steps: clean, ignored };
}

export interface BatchStepResult {
  step: number;
  kind: BatchStep['kind'];
  ok: boolean;
  /** The pause before the step, or of a wait_jitter, as the pacing slot answered or `ms` asked. */
  jitterMs?: number;
  /** How long that pause really took: longer on a busy machine, shorter when it was cut off. */
  sleptMs?: number;
  fileChooserOpen?: boolean;
  multiple?: boolean;
  /** What the page did beside the step: told once, so a step that hears of it has to pass it on. */
  dialogs?: DialogNotice[];
  downloads?: DownloadNotice[];
  fileWindow?: ReturnType<typeof fileWindowNotice>['fileWindow'];
  appLink?: AppLink;
  passkey?: PasskeyNotice['passkey'];
  expect?: ExpectReport;
  /** What became of an act (#183). A failed one ends the batch: the steps after it were meant for a page that has the value. */
  outcome?: Outcome;
  /** What the step waited for, when other tabs were using it. */
  inputLock?: InputLock;
  evidence?: OutcomeEvidence;
  challenge?: ChallengeSummary | null;
  /** navigate: the address was a file (see docs/downloads.md). */
  downloadId?: string;
  hint?: string;
  error?: string;
  code?: string;
  /** How much of a step that failed had been sent; left out where nothing was. */
  dispatched?: Dispatched;
}

const beside = (out: any): Pick<BatchStepResult, 'dialogs' | 'downloads' | 'fileWindow' | 'appLink' | 'passkey'> =>
  Object.fromEntries((['dialogs', 'downloads', 'fileWindow', 'appLink', 'passkey'] as const).filter(key => out?.[key]).map(key => [key, out[key]]));

export interface BatchInput extends DeadlineArgs {
  page?: PageRef;
  steps: BatchStep[];
  stopOnFailure?: boolean;
  budgetMs?: number;
  ifSnapshot?: string;
  dryRun?: boolean;
  /** false: no step looks at the page again only to say what changed. */
  changes?: boolean;
}

export interface BatchResult {
  ok: boolean;
  batchId: string;
  page?: number;
  completed: number;
  total: number;
  stoppedAt?: number;
  elapsedMs: number;
  tokensSavedEst: number;
  /** All pauses Waymark added in this batch: what was sampled, and the time they took. */
  pauses: { sampledMs: number; sleptMs: number };
  fileChooserOpen?: boolean;
  multiple?: boolean;
  steps: BatchStepResult[];
}

export interface BatchRuntimePort {
  audit: AuditLog;
  isPaused(): boolean;
  resolvePage(pageRef: PageRef | undefined, intent: 'read' | 'write' | 'navigate'): Promise<{ id: number }>;
  act(input: any): Promise<any>;
  upload(pageRef: PageRef | undefined, ref: string | undefined, files: string[], target?: any): Promise<any>;
  navigateAction(pageRef: PageRef | undefined, action: 'url', url: string): Promise<any>;
  wait(pageRef: PageRef | undefined, spec: { kind: 'time'; value: number; timeout?: number }): Promise<any>;
  snapshot(pageRef: PageRef | undefined): Promise<any>;
  read(pageRef: PageRef | undefined, limit?: number): Promise<any>;
  batchPauses(): PauseSampler;
  /** Whether a challenge on that tab is known and not over. */
  challengeOpen?(pageId: number): boolean;
  /** The `expect` of a step that is not an act. */
  expectOn(page: number, spec: ExpectSpec): Promise<ExpectReport>;
}
const NOT_ACTS = new Set<BatchStep['kind']>(['navigate', 'wait', 'wait_jitter', 'snapshot', 'read', 'upload']);
type PauseSampler = (pageId: number, kind: BatchPause, index: number) => Promise<number>;

async function pauseFor(ms: number): Promise<number> {
  const start = Date.now();
  if (ms > 0) await abortableSleep(ms, callSignal());
  return Date.now() - start;
}

const HARD_STOP_CODES = new Set(['ACCESS_DENIED', 'ACTION_DENIED', 'CONFIRM_DENIED', 'CONFIRM_TIMEOUT', 'CONFIRM_UNAVAILABLE', 'LOOP_DETECTED', 'USER_ABORTED', 'PAUSED', 'CONTROL_CHANGED', 'CLAIMED_BY_OTHER_TASK', 'CHANGED_BY_OTHER_TASK', 'HUMAN_TAKEOVER', 'TASK_STOPPED', 'TARGET_DRIFT', 'SNAPSHOT_STALE']);

/** `deadline`: the caller's time was over in this step (#154). */
function endedStep(failure: unknown): Pick<BatchStepResult, 'error' | 'code' | 'dispatched'> & { deadline?: true } {
  const { error, code, deadline, dispatched } = errorPayload(failure);
  return { error, ...(code ? { code } : {}), ...(dispatched ? { dispatched: dispatched as Dispatched } : {}), ...(deadline ? { deadline: true } : {}) };
}

/** Why no further step may start: the user holds the browser now, or held it since the batch began and may have edited the page (#175). */
function heldByUser(runtime: BatchRuntimePort, pageId: number): WaymarkError | undefined {
  if (runtime.isPaused()) return new WaymarkError('PAUSED', 'Paused by user');
  return controlChange({ pageId, taskId: currentActor()?.taskId });
}

async function executeStep(runtime: BatchRuntimePort, page: number, step: BatchStep, opts: { sample: () => Promise<number>; ifSnapshot?: string; dryRun?: boolean; last?: boolean; changes?: boolean }): Promise<any> {
  if (step.kind === 'wait_jitter') {
    if (opts.dryRun) return { jitterMs: 0 };
    // A length the caller gave is a wait of its own; only one left open is the pacing slot's to choose.
    const jitterMs = step.ms ?? await opts.sample();
    return { jitterMs, sleptMs: await untilDeadline(() => pauseFor(jitterMs), () => ({ dispatched: 'none' })), automatic: step.ms === undefined };
  }
  if (step.kind === 'wait') return opts.dryRun ? { dryRun: true, skipped: 'wait' } : await runtime.wait(page, { kind: 'time', value: Number(step.ms ?? 300) });
  if (step.kind === 'navigate') {
    if (opts.dryRun) return { dryRun: true, wouldNavigate: step.url };
    const nav = await runtime.navigateAction(page, 'url', String(step.url ?? ''));
    // The tab still shows the page it had, and the steps after this one were written for another (#84).
    if (nav?.outcome === 'download' && !opts.last) throw new WaymarkError('NAVIGATION_FAILED', `${nav.hint ?? 'This address is a file, not a page.'} The steps after it were meant for a page.`);
    return nav;
  }
  if (step.kind === 'snapshot') return await untilDeadline(() => runtime.snapshot(page), () => ({ dispatched: 'none' }));
  if (step.kind === 'read') return await untilDeadline(() => runtime.read(page), () => ({ dispatched: 'none' }));
  if (step.kind === 'upload') return opts.dryRun ? { dryRun: true, wouldUpload: step.files?.length ?? 0 } : await untilDeadline(() => runtime.upload(page, step.ref, step.files ?? [], step), () => ({ dispatched: 'unknown' }));
  return await runtime.act({ ...step, page, ...(opts.ifSnapshot ? { ifSnapshot: opts.ifSnapshot } : {}), ...(opts.dryRun ? { dryRun: true } : {}), ...(opts.changes === undefined ? {} : { changes: opts.changes }) });
}

/** The steps share the caller's deadline. When it passes, the result says how far the batch came. */
export async function runBatch(runtime: BatchRuntimePort, input: BatchInput): Promise<BatchResult> {
  return await withDeadline(input, () => runSteps(runtime, input));
}

async function runSteps(runtime: BatchRuntimePort, input: BatchInput): Promise<BatchResult> {
  if (!Array.isArray(input.steps) || !input.steps.length) throw usage('batch needs at least one step.');
  checkStepKeys(input.steps);
  for (const step of input.steps) checkExpect(step.expect);
  if (runtime.isPaused()) throw new WaymarkError('PAUSED', 'The user has paused automation in Waymark.');
  const batchId = randomUUID().slice(0, 8);
  const started = Date.now();
  const budget = Math.max(500, Number(input.budgetMs ?? 30_000));
  let pageId = typeof input.page === 'number' ? input.page : (await runtime.resolvePage(input.page, 'write')).id;
  const results: BatchStepResult[] = [];
  let stoppedAt: number | undefined;
  let sampler: PauseSampler | undefined;
  const sample: PauseSampler = (...pause) => (sampler ??= runtime.batchPauses())(...pause), pauses = { sampledMs: 0, sleptMs: 0 };
  const add = (sampledMs: number, sleptMs: number) => { pauses.sampledMs += sampledMs; pauses.sleptMs += sleptMs; };
  let lastWasDelay = true;
  let pendingChooser: { fileChooserOpen: true; multiple: boolean } | undefined;

  for (let i = 0; i < input.steps.length; i++) {
    const step = input.steps[i];
    if (deadlinePassed()) {
      results.push({ step: i, kind: step.kind, ok: false, ...endedStep(deadlineError()) });
      stoppedAt = i;
      break;
    }
    throwIfUserAborted(callSignal());
    const held = heldByUser(runtime, pageId);
    if (held) {
      results.push({ step: i, kind: step.kind, ok: false, ...endedStep(held) });
      stoppedAt = i;
      break;
    }
    if (Date.now() - started >= budget) {
      results.push({ step: i, kind: step.kind, ok: false, error: `Batch time budget exceeded (${budget} ms). budgetMs gives a batch more time.`, code: 'TIMEOUT' });
      stoppedAt = i;
      break;
    }
    let pause: { jitterMs: number; sleptMs: number } | undefined;
    if (!input.dryRun && !lastWasDelay && step.kind !== 'wait' && step.kind !== 'wait_jitter' && step.kind !== 'guide') {
      const jitterMs = await sample(pageId, 'batch-step', i), start = Date.now();
      // Out of time in the pause: the next turn of the loop says so.
      await pauseFor(jitterMs).catch(error => { if (!deadlinePassed()) throw error; });
      if (jitterMs) { pause = { jitterMs, sleptMs: Date.now() - start }; add(pause.jitterMs, pause.sleptMs); }
      // The next turn of the loop says why.
      if (deadlinePassed() || heldByUser(runtime, pageId)) { i--; lastWasDelay = true; continue; }
    }
    lastWasDelay = step.kind === 'wait' || step.kind === 'wait_jitter' || step.kind === 'guide';
    try {
      // A wait reports the challenge it ends on (#222). One that stood there before is what the caller is working on.
      const facedIt = step.kind === 'wait' && Boolean(runtime.challengeOpen?.(pageId));
      const out = await executeStep(runtime, pageId, step, { sample: () => sample(pageId, 'requested-wait', i), ifSnapshot: i === 0 ? input.ifSnapshot : undefined, dryRun: input.dryRun, last: i === input.steps.length - 1, changes: input.changes });
      if (typeof out?.page === 'number') pageId = out.page;
      if (step.kind === 'wait_jitter' && !input.dryRun) { pause = { jitterMs: out.jitterMs, sleptMs: out.sleptMs }; if (out.automatic) add(pause.jitterMs, pause.sleptMs); }
      const expectRes = (out?.expect ?? (step.expect && !input.dryRun && NOT_ACTS.has(step.kind) ? await runtime.expectOn(pageId, step.expect) : undefined)) as ExpectReport | undefined;
      const challenge = (out?.challenge ?? null) as ChallengeSummary | null;
      const challengeBlocked = challenge && !facedIt && ['human_required', 'ai_recovery_required', 'human_takeover'].includes(challenge.status);
      const acted = step.kind !== 'navigate' && out?.outcome ? { outcome: out.outcome as Outcome, ...(out.outcome === 'verified' || !out.evidence ? {} : { evidence: out.evidence as OutcomeEvidence }), ...(out.outcome === 'unknown' ? { dispatched: out.dispatched as Dispatched, hint: out.outcomeNote as string } : {}) } : undefined;
      const ok = (expectRes ? expectRes.passed : true) && acted?.outcome !== 'failed' && !challengeBlocked;
      const chooser = out?.fileChooserOpen ? { fileChooserOpen: true as const, multiple: Boolean(out.multiple) } : undefined;
      if (chooser) pendingChooser = chooser;
      else if (step.kind === 'upload' && ok) pendingChooser = undefined;
      results.push({ step: i, kind: step.kind, ok, ...pause, ...(chooser ?? {}), ...beside(out), ...acted, ...(out?.inputLock ? { inputLock: out.inputLock as InputLock } : {}), ...(expectRes ? { expect: expectRes } : {}), ...(challenge ? { challenge } : {}), ...(out?.outcome === 'download' ? { downloadId: out.downloadId, hint: out.hint } : {}) });
      if (!ok && input.stopOnFailure !== false) { stoppedAt = i; break; }
    } catch (err) {
      const { deadline, ...ended } = endedStep(err);
      results.push({ step: i, kind: step.kind, ok: false, ...pause, ...ended });
      if (input.stopOnFailure !== false || deadline || (ended.code && HARD_STOP_CODES.has(ended.code))) { stoppedAt = i; break; }
    }
  }
  const completed = stoppedAt === undefined ? input.steps.length : results.filter(r => r.ok).length;
  const ok = stoppedAt === undefined && results.every(r => r.ok);
  const tokensSavedEst = Math.max(0, (completed - 1) * 1200), stoppedBy = stoppedAt === undefined ? undefined : results.at(-1)?.code;
  runtime.audit.record({
    pageId, action: 'batch', status: ok ? 'success' : 'failure', durationMs: Date.now() - started,
    detail: { batchId, completed, total: input.steps.length, stepsCompleted: completed, tokensSavedEst, pauses, ...(stoppedBy ? { stoppedBy } : {}) }
  });
  return { ok, batchId, page: pageId, completed, total: input.steps.length, ...(stoppedAt !== undefined ? { stoppedAt } : {}), elapsedMs: Date.now() - started, tokensSavedEst, pauses, ...(pendingChooser ?? {}), steps: results };
}
