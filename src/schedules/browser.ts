import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { runAs, type Actor } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { identityLedger } from '../browser/persona/identityLedger.js';
import { stillStands } from '../browser/perception/readOutcome.js';
import type { ScriptInput } from '../browser/scripts/script.js';
import { withCallSignal } from '../core/callSignal.js';
import { checkProfile } from '../profiles.js';
import { WaymarkError } from '../errors.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { pageFailure, thrownFailure } from './failure.js';
import { RunEnded, ScheduleError, SitePushback, type Capture } from './plan.js';

type Plan = { id: string; name: string; url: string; script?: string; profile?: string; listing?: boolean };
const site = z.string().max(4096).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
});

// Saved manual scripts can write or upload. Only explicitly read-only shapes may run unattended.
const recipe = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('navigate'), url: site }),
  z.strictObject({ kind: z.enum(['read', 'snapshot']) }),
  z.strictObject({ kind: z.enum(['wait', 'wait_jitter']), ms: z.number().int().min(0).optional() }),
  z.strictObject({ kind: z.literal('scroll'), direction: z.enum(['up', 'down', 'left', 'right']).optional(), amount: z.number().int().positive().optional(),
    dx: z.number().min(-100_000).max(100_000).optional(), dy: z.number().min(-100_000).max(100_000).optional() })
])).min(1);

type Saved = { name: string; steps: unknown; inputs?: ScriptInput[] };
/** Nobody is there to give them. */
const needsInputs = (script: Pick<Saved, 'inputs'>) => (script.inputs ?? []).some(input => input.required);

export async function scriptNames(runtime: BrowserRuntime): Promise<string[]> {
  const { scripts } = await runtime.manageScripts({ action: 'list' }) as { scripts: Saved[] };
  return scripts.filter(item => !needsInputs(item) && recipe.safeParse(item.steps).success).map(item => item.name);
}

/** The browser a profile has its pages in, for the record of a run. */
export function openedIn(profile: string): { browser?: string } { const browser = identityLedger.browserOf(profile); return browser ? { browser } : {}; }

function checkSite(value: string, origin: string) {
  if (!site.safeParse(value).success || new URL(value).origin !== origin) throw new RunEnded('Schedule stopped: navigation outside the configured origin.', { code: 'OTHER_SITE' });
}

/** Answers that mean stop for everyone behind this exit, not only for this page. */
const REFUSALS = new Set([403, 429]);
const PUSHBACK = new Set(['challenge', 'login_wall']);
/** Why everyone should leave the site alone for a while, or nothing. */
export function pushbackReason({ httpStatus, outcome, challenge }: { httpStatus?: unknown; outcome?: string; challenge?: unknown }): string | undefined {
  return REFUSALS.has(httpStatus as number) ? `HTTP ${httpStatus}` : stillStands(challenge) ? 'challenge' : PUSHBACK.has(outcome ?? '') ? outcome : undefined;
}
function checkPushback(answer: { httpStatus?: unknown; outcome?: string; challenge?: unknown }) {
  const reason = pushbackReason(answer);
  if (reason) throw new SitePushback(reason);
}

async function loadSteps(runtime: BrowserRuntime, name: string | undefined, origin: string) {
  if (!name) return [];
  const { script } = await runtime.manageScripts({ action: 'get', name }) as { script: Saved };
  if (needsInputs(script)) throw new RunEnded('Schedule stopped: the script needs inputs, and a schedule has none to give.', { code: 'NEEDS_INPUTS' });
  const parsed = recipe.safeParse(script.steps);
  if (!parsed.success) throw new RunEnded('Schedule requires a read-only script: navigate, read, snapshot, wait and scroll.', { code: 'NOT_READ_ONLY' });
  for (const step of parsed.data) if (step.kind === 'navigate') checkSite(step.url, origin);
  return parsed.data;
}

async function collect(runtime: BrowserRuntime, plan: Plan, signal: AbortSignal, actor: Actor, made: NonNullable<Parameters<Capture>[2]>) {
  if (!site.safeParse(plan.url).success) throw new ScheduleError('Schedule requires a valid HTTP(S) site.');
  const origin = new URL(plan.url).origin;
  // Freeze the validated recipe before opening any tab; a concurrent edit cannot replace its steps.
  const steps = await loadSteps(runtime, plan.script, origin), scriptHash = createHash('sha256').update(JSON.stringify(steps)).digest('hex');
  made.script = { name: plan.script ?? '', sha256: scriptHash };
  signal.throwIfAborted();
  // A profile removed since the plan was saved stops the run: falling back would use another account's sign-in and exit.
  let profile: string;
  try { profile = checkProfile(runtime.getConfig(), plan.profile); }
  catch { throw new RunEnded(`Profile "${plan.profile}" no longer exists. Choose another one for this schedule.`, { code: 'PROFILE_GONE', values: { profile: plan.profile ?? '' } }); }
  const { id } = await runtime.tabs('new', undefined, undefined, { profile }) as { id: number };
  if (!Number.isSafeInteger(id) || id <= 0) throw new RunEnded('Schedule could not create a tab.', { code: 'NO_TAB' });
  Object.assign(made, openedIn(profile));
  const guard = () => {
    signal.throwIfAborted();
    runtime.assertTaskTabWrite(id);
    const owner = runtime.tabOwnership.get(id);
    if (owner?.touched || (owner && owner.taskId !== actor.taskId)) throw new RunEnded('Schedule tab has been taken over.', { code: 'NO_TAB' });
  };
  const read = async (metadata = false) => {
    guard();
    const result = await runtime.read(id, 32_000, 'text', metadata ? { metadataOrigin: origin, listing: plan.listing, furniture: true } : {});
    guard();
    checkSite(result.url, origin);
    checkSite(result.final, origin);
    checkPushback({ httpStatus: result.evidence?.httpStatus, outcome: result.outcome });
    // An error page has words too, and they are not what the schedule is for.
    if (result.outcome !== 'content' || Number(result.evidence?.httpStatus) >= 500) throw pageFailure({ ...result.evidence?.navFailure as object, httpStatus: result.evidence?.httpStatus }) ?? new RunEnded('Schedule stopped: ' + result.outcome, { code: 'NOTHING_READ' });
    return { title: result.title, url: result.final, text: result.text, metadata: result.metadata ?? {}, ...(result.furniture?.length ? { furniture: result.furniture } : {}), ...(result.listing ? { listing: result.listing } : {}) };
  };
  const runSteps = async () => {
    for (const step of [{ kind: 'navigate' as const, url: plan.url }, ...steps]) {
      guard();
      if (step.kind === 'navigate') {
        const nav = await runtime.navigateAction(id, 'url', step.url).catch(error => {
          if (error instanceof WaymarkError) checkPushback(error.data);
          throw thrownFailure(error) ?? error;
        }) as { url: string; httpStatus?: number; challenge?: unknown; outcome?: string };
        checkSite(nav.url, origin);
        checkPushback(nav);
        if (nav.outcome === 'download') throw new RunEnded('Schedule stopped: the address is a file, not a page.', { code: 'IS_A_FILE' });
        if (nav.outcome === 'partial') throw new RunEnded('Schedule stopped: the page did not finish loading.', { code: 'NOT_LOADED' });
      } else if (step.kind === 'read') {
        await read();
      } else {
        if (step.kind === 'scroll' || step.kind === 'snapshot') await read();
        guard();
        const result = await runtime.batch({ page: id, steps: [step] });
        checkPushback({ challenge: result.steps.map(({ challenge }) => challenge).find(stillStands) });
        if (!result.ok || result.page !== id) throw new RunEnded('Schedule stopped: ' + step.kind, { code: 'STEP_FAILED', values: { step: step.kind } });
      }
    }
  };
  try {
    await runtime.asOneCall(runSteps);
    return { ...await read(true), scriptHash };
  } finally {
    const owner = runtime.tabOwnership.get(id);
    if (!owner?.touched && (!owner || owner.taskId === actor.taskId) && !runtime.isPaused()) {
      await runtime.tabs('close', id).catch(() => runtime.audit.record({ pageId: id, action: 'schedule.cleanup', status: 'warning' }));
    }
  }
}

/** Runs a schedule's work as a task of its own, so that it is on the Tasks page and in the ledger, and its tabs close with it. */
export async function asScheduledTask<T>(runtime: BrowserRuntime, tasks: TaskStore | undefined, plan: { id: string; name: string; url?: string }, signal: AbortSignal,
  kind: { transport: Actor['transport']; step: string; /** Whether it stopped before its work was done, which is no failure. */ short?: (result: T) => boolean }, work: (actor: Actor) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const session = 'schedule:' + randomUUID();
  const task = tasks?.connect(session, { kind: 'unknown', label: 'Waymark Scheduler' });
  const actor: Actor = { agent: 'waymark-scheduler', source: 'declared', transport: kind.transport, session,
    call: randomUUID(), tool: 'schedule', taskId: task?.id };
  const endCall = task && tasks?.beginCall(task.id);
  let status: 'failed' | 'stopped' | 'done' = 'failed';
  try {
    if (task) tasks?.rename(task.id, plan.name);
    // What it returned after its time was over counts too (scheduler.ts): whoever ended by itself has done its work.
    const result = await runAs(actor, () => withCallSignal(signal, () => work(actor)));
    status = kind.short?.(result) ? 'stopped' : 'done';
    return result;
  } finally {
    endCall?.();
    runtime.audit.record({ actor, action: kind.step, status: status === 'failed' ? 'failure' : 'success', detail: { scheduleId: plan.id } });
    if (task && tasks) {
      tasks.record(task.id, kind.step, { page: actor.pageUsed, url: plan.url, chars: 0, failed: status === 'failed' });
      tasks.finish(task.id, status, true);
      tasks.disconnect(session, 0);
    }
  }
}

export function createBrowserRunner(runtime: BrowserRuntime, tasks?: TaskStore) {
  return (plan: Plan, signal: AbortSignal, made: Parameters<Capture>[2] = {}) =>
    asScheduledTask(runtime, tasks, plan, signal, { transport: 'internal', step: 'schedule.collect' }, async actor => {
      const sample = await collect(runtime, plan, signal, actor, made);
      signal.throwIfAborted();
      return sample;
    });
}
