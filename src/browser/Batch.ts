import { randomUUID } from 'node:crypto';
import type { AuditLog } from '../audit/AuditLog.js';
import { WaymarkError, errorPayload, usage } from '../errors.js';
import type { ChallengeSummary, TypingCadenceOptions, TypingSpeedTier } from '../types.js';
import type { ExpectReport, ExpectSpec } from './Expect.js';
import type { PageRef } from './PageRef.js';
import type { TargetQuery } from './perception/isolatedTarget.js';

export interface BatchStep {
  kind: 'scroll' | 'hover' | 'wait' | 'wait_jitter' | 'click' | 'fill' | 'type' | 'press' | 'select' | 'drag' | 'navigate' | 'snapshot' | 'read' | 'upload';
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
  dx?: number;
  dy?: number;
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
  expect?: ExpectSpec;
}

export interface BatchStepResult {
  step: number;
  kind: BatchStep['kind'];
  ok: boolean;
  jitterMs?: number;
  fileChooserOpen?: boolean;
  multiple?: boolean;
  expect?: ExpectReport;
  challenge?: ChallengeSummary | null;
  error?: string;
  code?: string;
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
}

/** Log-normal human micro-reaction jitter (median ~240 ms, clamped 110-680 ms) to break fixed LLM round-trip cadence. */
export function sampleHumanJitterMs(minMs = 110, maxMs = 680): number {
  const u1 = Math.max(1e-6, Math.random());
  const u2 = Math.random();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const raw = Math.exp(Math.log(240) + 0.38 * z);
  return Math.round(Math.max(minMs, Math.min(maxMs, raw)));
}

async function executeStep(runtime: BatchRuntimePort, page: number | undefined, step: BatchStep): Promise<any> {
  if (step.kind === 'wait_jitter') {
    const ms = step.ms ?? sampleHumanJitterMs();
    await new Promise(r => setTimeout(r, ms));
    return { jitterMs: ms };
  }
  if (step.kind === 'wait') return await runtime.wait(page, { kind: 'time', value: Number(step.ms ?? 300) });
  if (step.kind === 'navigate') return await runtime.navigateAction(page, 'url', String(step.url ?? ''));
  if (step.kind === 'snapshot') return await runtime.snapshot(page);
  if (step.kind === 'read') return await runtime.read(page);
  if (step.kind === 'upload') return await runtime.upload(page, step.ref, step.files ?? [], step);
  return await runtime.act({ ...step, page });
}

export async function runBatch(
  runtime: BatchRuntimePort,
  input: { page?: PageRef; steps: BatchStep[]; stopOnFailure?: boolean; budgetMs?: number }
): Promise<BatchResult> {
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 25) {
    throw usage('batch needs between 1 and 25 steps.');
  }
  if (runtime.isPaused()) throw new WaymarkError('PAUSED', 'The user has paused automation in Waymark.');
  const batchId = randomUUID().slice(0, 8);
  const started = Date.now();
  const budget = Math.max(500, Math.min(120_000, Number(input.budgetMs ?? 30_000)));
  let pageId = typeof input.page === 'number' ? input.page : (await runtime.resolvePage(input.page, 'write')).id;
  const results: BatchStepResult[] = [];
  let stoppedAt: number | undefined;
  let lastWasDelay = true;
  let pendingChooser: { fileChooserOpen: true; multiple: boolean } | undefined;

  for (let i = 0; i < input.steps.length; i++) {
    const step = input.steps[i];
    if (runtime.isPaused()) {
      results.push({ step: i, kind: step.kind, ok: false, error: 'Paused by user', code: 'PAUSED' });
      stoppedAt = i;
      break;
    }
    if (Date.now() - started >= budget) {
      results.push({ step: i, kind: step.kind, ok: false, error: 'Batch time budget exceeded', code: 'TIMEOUT' });
      stoppedAt = i;
      break;
    }
    let jitterMs: number | undefined;
    if (!lastWasDelay && step.kind !== 'wait' && step.kind !== 'wait_jitter') {
      jitterMs = sampleHumanJitterMs();
      await new Promise(r => setTimeout(r, jitterMs));
    }
    lastWasDelay = step.kind === 'wait' || step.kind === 'wait_jitter';
    try {
      const out = await executeStep(runtime, pageId, step);
      if (typeof out?.page === 'number') pageId = out.page;
      const expectRes = out?.expect as ExpectReport | undefined;
      const challenge = (out?.challenge ?? null) as ChallengeSummary | null;
      const challengeBlocked = challenge && ['human_required', 'ai_recovery_required', 'human_takeover'].includes(challenge.status);
      const ok = (expectRes ? expectRes.passed : true) && !challengeBlocked;
      const chooser = out?.fileChooserOpen ? { fileChooserOpen: true as const, multiple: Boolean(out.multiple) } : undefined;
      if (chooser) pendingChooser = chooser;
      else if (step.kind === 'upload' && ok) pendingChooser = undefined;
      results.push({ step: i, kind: step.kind, ok, ...(jitterMs ? { jitterMs } : {}), ...(chooser ?? {}), ...(expectRes ? { expect: expectRes } : {}), ...(challenge ? { challenge } : {}) });
      if (!ok && input.stopOnFailure !== false) { stoppedAt = i; break; }
    } catch (err) {
      const payload = errorPayload(err);
      results.push({ step: i, kind: step.kind, ok: false, ...(jitterMs ? { jitterMs } : {}), error: payload.error, ...(payload.code ? { code: payload.code } : {}) });
      if (input.stopOnFailure !== false) { stoppedAt = i; break; }
    }
  }
  const completed = stoppedAt === undefined ? input.steps.length : results.filter(r => r.ok).length;
  const ok = stoppedAt === undefined && results.every(r => r.ok);
  const tokensSavedEst = Math.max(0, (completed - 1) * 1200);
  runtime.audit.record({
    pageId, action: 'batch', status: ok ? 'success' : 'failure', durationMs: Date.now() - started,
    detail: { batchId, completed, total: input.steps.length, stepsCompleted: completed, tokensSavedEst }
  });
  return { ok, batchId, page: pageId, completed, total: input.steps.length, ...(stoppedAt !== undefined ? { stoppedAt } : {}), elapsedMs: Date.now() - started, tokensSavedEst, ...(pendingChooser ?? {}), steps: results };
}
