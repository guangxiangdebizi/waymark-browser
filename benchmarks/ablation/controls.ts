import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { runAs } from '../../src/audit/Actor.js';
import type { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { agentActor } from './backend.js';
import { canonicalSha256, sha256 } from './canonical.js';
import { createAdapter, createRuntime, type RunConfig } from './config.js';
import { JsonlAppender, readRows } from './ledger.js';
import { DomObserver } from './observe.js';
import { guardAttempt } from './navGuard.js';
import { clearBrowserState } from './runners.js';
import { verifyLedger } from './verifyLedger.js';

/**
 * Background controls for the DOM change counts (#103), aligned to each recorded attempt's own timeline (review r6
 * §1.4, §7.2): one row per (attempt, timeline digest, control kind, policy digest), each from its own lease of the same
 * initial state. Resumable: a key already in controls.jsonl is not run again; every controls session ends with a seal
 * row (controls.seals.jsonl), and the summary uses sealed rows only.
 * - no-action: the start page left alone for the attempt's wall time;
 * - snapshot-only: Waymark snapshots at the attempt's observation times, nothing else;
 * - scripted-human: the task done with plain Playwright input, each step at the time the attempt dispatched the
 *   matching atomic action. A human script with another number of steps than the attempt's actions, or an end state
 *   other than the attempt's, is recorded not comparable (never paired with a failed trajectory).
 * Every row keeps target and actual offsets. These are window totals, not an attribution of changes to the engine.
 */

type HumanStep = (page: Page) => Promise<unknown>;

const FIXTURE_HUMAN: Record<string, { steps: HumanStep[]; settle: HumanStep }> = {
  'form-onboarding': {
    steps: [
      page => page.getByRole('textbox', { name: 'Full name' }).fill('Ada Quist'),
      page => page.getByRole('textbox', { name: 'Work email' }).fill('ada.quist@example.test'),
      page => page.getByRole('radio', { name: 'Finance' }).check(),
      page => page.getByRole('textbox', { name: 'Start date' }).fill('2027-01-11'),
      page => page.getByRole('checkbox', { name: 'I confirm these details are correct' }).check(),
      page => page.getByRole('button', { name: 'Submit for approval' }).click()
    ],
    settle: page => page.getByText('Submitted as request').waitFor()
  },
  'contact-edit': {
    steps: [
      page => page.getByRole('link', { name: 'Edit Lena Ortiz, Porto' }).click(),
      page => page.getByRole('textbox', { name: 'Phone' }).fill('+351 912 000 431'),
      page => page.getByRole('button', { name: 'Save changes' }).click()
    ],
    settle: page => page.getByText('Saved').waitFor()
  },
  'order-lookup': {
    steps: [page => page.getByRole('link', { name: 'Details for order SO-5523' }).click()],
    settle: page => page.getByText('Tracking code').waitFor()
  }
};

const HUMAN_SCRIPTS: Record<string, Record<string, { steps: HumanStep[]; settle: HumanStep }>> = { fixture: FIXTURE_HUMAN };
export const CONTROLS = ['no-action', 'snapshot-only', 'scripted-human'] as const;
/** The control policy (its digest is part of every row's key): change it and the controls run again. */
export const CONTROL_POLICY = Object.freeze({ schema: 'wm-ablation-control-policy/1', clock: 'offsets from the attempt\'s first request', human: 'one step per atomic dispatch, at its offset', snapshot: 'one Waymark snapshot per observation call, at its offset' });
const POLICY_SHA = canonicalSha256(CONTROL_POLICY);

export interface Timeline { wall_ms: number; observations: number[]; actions: Array<{ at: number; kind: string }> }

/** The attempt's timeline from its recorded rows: offsets (ms) from its first request. */
export function timelineOf(rows: { requests: Array<Record<string, unknown>>; actions: Array<Record<string, unknown>> }, wallMs: number): Timeline {
  const sent = rows.requests.filter(r => r.phase === 'sent').map(r => Date.parse(String(r.sent_at)));
  const t0 = sent.length ? Math.min(...sent) : 0;
  const at = (iso: unknown) => Math.max(0, Date.parse(String(iso)) - t0);
  return {
    wall_ms: wallMs,
    observations: rows.actions.filter(r => r.type === 'call' && (r.tool === 'snapshot' || r.tool === 'read') && !r.refused).map(r => at(r.started_at)),
    actions: rows.actions.filter(r => r.type === 'atomic' && r.phase === 'dispatch').map(r => ({ at: at(r.at), kind: String(r.kind) }))
  };
}

const keyOf = (attempt: string, timeline: string, kind: string, policy: string) => `${attempt}\0${timeline}\0${kind}\0${policy}`;

async function until(started: number, offset: number): Promise<number> {
  const wait = offset - (performance.now() - started);
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  return Math.round(performance.now() - started);
}

/** Runs the missing controls of every recorded attempt (ended, with an environment record); returns the rows written. */
export async function runControls(runDir: string, config: RunConfig): Promise<number> {
  const dataset = verifyLedger(runDir, 'recoverable');
  const attempts = dataset.shards.flatMap(shard => [...shard.records.values()].filter(r => r.index.ended && r.env && r.index.ended.outcome !== 'harness_error').map(r => ({
    record: r, rows: { requests: shard.requests.filter(q => q.attempt_id === r.index.owner.attempt_id) as unknown as Array<Record<string, unknown>>, actions: shard.actions.filter(a => a.attempt_id === r.index.owner.attempt_id) }
  })));
  const path = join(runDir, 'controls.jsonl');
  const done = new Set(readRows<{ attempt_id: string; timeline_sha256: string; kind: string; policy_sha256: string }>(path).rows.map(r => keyOf(r.attempt_id, r.timeline_sha256, r.kind, r.policy_sha256)));
  const adapter = createAdapter(config.adapter);
  const { runtime, dir } = await createRuntime(config.wait_policy);
  const writer = new JsonlAppender(path);
  const session_id = randomUUID();
  let rows = 0;
  try {
    await adapter.start();
    for (const { record, rows: attemptRows } of attempts) {
      const { index, env } = record, ended = index.ended!;
      const timeline = timelineOf(attemptRows, ended.timings.wall_ms), timelineSha = canonicalSha256(timeline);
      const cell = dataset.plan!.cells.find(c => c.key === index.owner.cell)!;
      for (const kind of CONTROLS) {
        if (done.has(keyOf(index.owner.attempt_id, timelineSha, kind, POLICY_SHA))) continue;
        const control = `control-${session_id}-${rows}`;
        const lease = await adapter.lease({ owner: { run_id: 'controls', cell: cell.key, attempt_id: control, worker: -1, session_id, epoch: 0 }, task_id: cell.coords.task_id, seed_position: cell.coords.seed_position, fence: () => undefined });
        try {
          await lease.restore();
          const { issue, witness } = await lease.prepare();
          const row = await oneControl(runtime, issue, kind, timeline, HUMAN_SCRIPTS[adapter.benchmark]?.[cell.coords.task_id], session_id, control);
          lease.stopNewActions('control done');
          await lease.settle();
          const sealed = await lease.seal();
          const reasons = [
            ...(witness.initial_sha256 !== env!.witness.initial_sha256 ? ['the control did not start from the attempt\'s initial state'] : []),
            ...row.reasons,
            ...(kind === 'scripted-human' && sealed.record.final_sha256 !== env!.final_sha256 ? ['the scripted human end state is not the attempt\'s end state'] : [])
          ];
          writer.append({
            schema: 'wm-ablation-control/2', session_id, at: new Date().toISOString(), attempt_id: index.owner.attempt_id, cell: cell.key, kind, timeline_sha256: timelineSha, policy_sha256: POLICY_SHA,
            comparable: reasons.length === 0, not_comparable: reasons.length ? reasons.join('; ') : null, target_offsets: row.target, actual_offsets: row.actual, max_deviation_ms: row.deviation,
            final_sha256: sealed.record.final_sha256, attempt_final_sha256: env!.final_sha256, duration_ms: row.duration_ms, ...row.dom, blocked_requests: row.blocked
          }, true);
          rows++;
        } finally { await lease.release(); }
      }
    }
  } finally {
    writer.close();
    sealControls(runDir);
    await runtime.close().catch(() => undefined);
    await adapter.stop().catch(() => undefined);
    if (existsSync(dir)) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left behind if the browser still holds a file */ } }
  }
  return rows;
}

/** Appends a seal of controls.jsonl as it is now (bytes, rows, SHA-256). */
export function sealControls(runDir: string): void {
  const path = join(runDir, 'controls.jsonl');
  const bytes = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  const seals = new JsonlAppender(join(runDir, 'controls.seals.jsonl'));
  try { seals.append({ at: new Date().toISOString(), bytes: bytes.length, rows: bytes.toString('utf8').split('\n').filter(Boolean).length, sha256: sha256(bytes) }, true); } finally { seals.close(); }
}

async function oneControl(runtime: BrowserRuntime, issue: { startUrl: string; allowedOrigins: string[] }, kind: typeof CONTROLS[number], timeline: Timeline, human: { steps: HumanStep[]; settle: HumanStep } | undefined, session: string, control: string) {
  const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
  const page = await runtime.getPage(tab.id);
  await clearBrowserState(page, issue.allowedOrigins);
  // Review r7 §2.1: the control's writes carry its own attempt label and one operation per human step, like an attempt's.
  let op: string | null = null;
  const guard = await guardAttempt(page, issue.allowedOrigins, { attempt_id: control, op: () => op });
  const reasons: string[] = [], target: number[] = [], actual: number[] = [];
  try {
    const observer = await DomObserver.attach(page);
    await runtime.navigateAction(tab.id, 'url', issue.startUrl);
    await observer.markStart();
    const started = performance.now();
    if (kind === 'no-action') { target.push(timeline.wall_ms); actual.push(await until(started, timeline.wall_ms)); }
    if (kind === 'snapshot-only') for (const offset of timeline.observations) { target.push(offset); actual.push(await until(started, offset)); await runAs(agentActor(`control-${session}`), () => runtime.snapshot(tab.id)); }
    if (kind === 'scripted-human') {
      if (!human) reasons.push('no scripted human for this task');
      else {
        if (human.steps.length !== timeline.actions.length) reasons.push(`timeline mismatch: ${timeline.actions.length} atomic actions, ${human.steps.length} human steps`);
        for (const [i, step] of human.steps.entries()) { const offset = timeline.actions[i]?.at ?? 0; target.push(offset); actual.push(await until(started, offset)); op = `${control}:${i + 1}`; await step(page); }
        await human.settle(page);
      }
    }
    const duration_ms = Math.round(performance.now() - started);
    const deviation = target.length ? Math.max(...target.map((t, i) => Math.abs(actual[i] - t))) : 0;
    return { reasons, target, actual, deviation, duration_ms, dom: await observer.cutoff(), blocked: guard.blocked().length };
  } finally {
    await guard.release();
    await runtime.tabs('close', tab.id).catch(() => undefined);
  }
}
