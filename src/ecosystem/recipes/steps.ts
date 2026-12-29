import { createHash } from 'node:crypto';
import { filledItem, fillDeep, fillTemplate, lookup, type CollectStep, type ProgramStep, type Recipe, type RecipeCondition, type RecipeStep, type RecipeTarget, type TemplateScope } from '../../core/plaza/recipe.js';
import type { SitePackRef, TargetWay } from '../../core/plaza/sitePack.js';
import { timerMs } from '../../core/deadline.js';
import { WaymarkError } from '../../errors.js';
import type { ActKind, ElementState, RecipePage, RecipeVisits } from './driver.js';
import { note, standsAt, type RunRecord } from './journal.js';
import { inTurn, listKey } from './turns.js';

/**
 * How one step of a recipe is carried out (#94). The runner (runner.ts) owns phases, the gate and the journal; this file
 * owns what happens inside a phase: targets tried in the pack's order, waits that end on a condition or a deadline,
 * branches, bounded loops, and the check that every page the run reaches is one of its origins.
 */

export interface StepContext {
  record: RunRecord;
  page: RecipePage;
  profile: string;
  recipe: Recipe;
  /** The pack whose named targets the steps use, and how to find any other pack by id. */
  pack?: SitePackRef;
  packOf: (id: string) => SitePackRef | undefined;
  origins: string[];
  scope: TemplateScope;
  /** When the phase's budget is used up. `given`: somebody gave the run that time (runner.ts phaseEnd). */
  deadline: number;
  given?: boolean;
  phase: string;
  signal: AbortSignal;
  visits?: RecipeVisits;
  /** A forEach item is begun or done: the runner writes the journal. */
  checkpoint: () => void;
  readList: (step: Extract<RecipeStep, { kind: 'readList' }>, ctx: StepContext) => Promise<unknown[]>;
  /** Reads many pages in profiles of its own (#330); the runner keeps what it found. */
  collect: (step: CollectStep, ctx: StepContext) => Promise<void>;
  /** Runs a program of this computer; the runner keeps what it left. */
  program: (step: ProgramStep, ctx: StepContext) => Promise<void>;
  /** Rows a list read: the runner keeps them beside the run's record. */
  onRows?: (rows: Array<Record<string, unknown>>) => void;
}

const STEP_TIMEOUT = 15_000;
const POLL_MS = 200;
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(stopped()); }, { once: true });
});
export const stopped = () => new WaymarkError('USER_ABORTED', 'The run was stopped by hand. What was done before stays done; running it again continues from here.', { reason: 'RUN_STOPPED' });

/** Time left for one step: its own limit, but never past the phase's budget. */
export function timeLeft(ctx: StepContext, own = STEP_TIMEOUT): number {
  if (ctx.signal.aborted) throw stopped();
  const left = ctx.deadline - Date.now();
  if (left <= 0) throw new WaymarkError('TIMEOUT', `Phase "${ctx.phase}" used up its budget. What it did so far stays done; running it again continues with this phase.`, { reason: 'PHASE_BUDGET', phase: ctx.phase, ...(ctx.given ? { given: true } : {}) });
  return Math.max(100, timerMs(Math.min(own, left)));
}

/** The origins a navigation may reach: about:blank, or one of the recipe's. */
export function checkOrigin(url: string, ctx: Pick<StepContext, 'origins' | 'phase'>): void {
  if (!/^https?:/i.test(url)) return;
  const origin = new URL(url).origin;
  if (ctx.origins.includes(origin)) return;
  throw new WaymarkError('NAVIGATION_FAILED', `The run reached ${origin}, which is not one of the sites this recipe may open (${ctx.origins.join(', ') || 'none'}). It stopped here, in phase "${ctx.phase}"; nothing more was done.`, { reason: 'ORIGIN_BLOCKED', origin, allowed: ctx.origins, phase: ctx.phase });
}

/** The ways to find a target: a named target of the pack, or ways written in the recipe. Placeholders are filled. */
export function waysOf(target: RecipeTarget, ctx: Pick<StepContext, 'pack' | 'scope'>): { ways: TargetWay[]; label: string } {
  if (typeof target !== 'string') {
    const ways = Array.isArray(target) ? target : [target];
    return { ways: fillDeep(ways, ctx.scope), label: JSON.stringify(ways[0]) };
  }
  const name = String(fillTemplate(target, ctx.scope));
  const ways = ctx.pack?.sitePack.targets?.[name];
  if (!ctx.pack) throw new WaymarkError('USAGE', `The recipe names the target "${name}" but uses no site pack. Nothing was done on the page.`, { reason: 'TARGET_WITHOUT_PACK', target: name });
  if (!ways) throw new WaymarkError('TARGET_NOT_FOUND', `Site pack ${ctx.pack.id} ${ctx.pack.version} names no target "${name}". It names: ${Object.keys(ctx.pack.sitePack.targets ?? {}).join(', ') || 'none'}. Nothing was done on the page; update the pack or the recipe.`, { reason: 'TARGET_NOT_IN_PACK', pack: ctx.pack.id, version: ctx.pack.version, target: name });
  return { ways: fillDeep(ways, ctx.scope), label: `"${name}" of ${ctx.pack.id} ${ctx.pack.version}` };
}

const notFound = (error: unknown) => error instanceof WaymarkError && error.code === 'TARGET_NOT_FOUND';

/** Tries the ways in order; only "not found" moves on to the next. */
async function withWays(target: RecipeTarget, ctx: StepContext, work: (way: TargetWay) => Promise<void>): Promise<number> {
  const { ways, label } = waysOf(target, ctx);
  for (const [index, way] of ways.entries()) {
    try { await work(way); return index; } catch (error) { if (!notFound(error)) throw error; }
  }
  throw new WaymarkError('TARGET_NOT_FOUND', `Target ${label} is not on this page: none of its ${ways.length} ways matched. Nothing was done on the page in this step (phase "${ctx.phase}"). Update the site pack, or check that the recipe opened the page it expects.`,
    { reason: 'PACK_TARGET_NOT_FOUND', target: label, tried: ways, phase: ctx.phase, ...(ctx.pack ? { pack: ctx.pack.id, version: ctx.pack.version } : {}) });
}

/** What the first way that finds the element sees of it. A page that does not answer has the time of a step, and no more than the phase has left. */
export async function probe(target: RecipeTarget, ctx: StepContext): Promise<ElementState> {
  for (const way of waysOf(target, ctx).ways) {
    const state = await ctx.page.probe(way, Math.min(STEP_TIMEOUT, ctx.deadline - Date.now()));
    if (state.found) return state;
  }
  return { found: false };
}

const norm = (value: unknown) => String(value ?? '').replace(/\s+/g, ' ').trim();

export async function holds(condition: RecipeCondition, ctx: StepContext): Promise<boolean> {
  if ('not' in condition) return !await holds(condition.not, ctx);
  if ('all' in condition) { for (const item of condition.all) if (!await holds(item, ctx)) return false; return true; }
  if ('any' in condition) { for (const item of condition.any) if (await holds(item, ctx)) return true; return false; }
  if ('var' in condition) {
    const value = condition.var.includes('.') ? lookup(ctx.scope, condition.var) : ctx.scope.vars[condition.var];
    if (condition.empty !== undefined) return condition.empty === (value === undefined || value === '' || (Array.isArray(value) && !value.length));
    return norm(value) === norm(fillDeep(condition.equals, ctx.scope));
  }
  if ('url' in condition) {
    const url = await ctx.page.url();
    return (condition.url.equals === undefined || url === fillTemplate(condition.url.equals, ctx.scope)) && (condition.url.contains === undefined || url.includes(String(fillTemplate(condition.url.contains, ctx.scope))));
  }
  if ('text' in condition) {
    const state = await probe(condition.text, ctx), text = norm(state.value ?? state.text);
    if (!state.found) return false;
    return (condition.equals === undefined || text === norm(fillTemplate(condition.equals, ctx.scope))) && (condition.contains === undefined || text.includes(norm(fillTemplate(condition.contains, ctx.scope))));
  }
  const [kind, target] = Object.entries(condition)[0] as [string, RecipeTarget];
  const state = await probe(target, ctx);
  if (kind === 'exists') return state.found;
  if (kind === 'visible') return state.found && state.visible !== false;
  if (kind === 'enabled') return state.found && state.enabled !== false;
  if (kind === 'disabled') return state.found && state.enabled === false;
  return state.found && state.checked === true;
}

/** A condition in words, for a failure a person reads. */
export function describe(condition: RecipeCondition): string {
  if ('not' in condition) return `not (${describe(condition.not)})`;
  if ('all' in condition) return condition.all.map(describe).join(' and ');
  if ('any' in condition) return condition.any.map(describe).join(' or ');
  if ('var' in condition) return `${condition.var} ${condition.empty !== undefined ? (condition.empty ? 'is empty' : 'is not empty') : `is ${JSON.stringify(condition.equals)}`}`;
  if ('url' in condition) return `the address ${condition.url.equals !== undefined ? `is ${condition.url.equals}` : `contains ${condition.url.contains}`}`;
  const [kind, target] = Object.entries(condition)[0] as [string, RecipeTarget];
  return `${typeof target === 'string' ? `"${target}"` : JSON.stringify(target)} ${kind === 'text' ? 'shows the text' : kind}`;
}

async function waitUntil(condition: RecipeCondition, ctx: StepContext, own?: number): Promise<void> {
  const until = Date.now() + timeLeft(ctx, own);
  while (!await holds(condition, ctx)) {
    if (Date.now() >= until) throw new WaymarkError('TIMEOUT', `Waited for ${describe(condition)} in phase "${ctx.phase}", and it did not happen in time. Nothing more was done; running it again continues with this phase.`, { reason: 'WAIT_UNTIL', phase: ctx.phase, condition });
    await sleep(Math.min(POLL_MS, Math.max(0, until - Date.now())), ctx.signal);
  }
}

async function navigate(url: string, ctx: StepContext): Promise<void> {
  checkOrigin(url, ctx);
  await ctx.visits?.enter(url, ctx.profile);
  const reached = await ctx.page.navigate(url, timeLeft(ctx, 60_000));
  ctx.record.stands = reached.challenge ? standsAt(reached.url) : undefined;
  if (reached.challenge) {
    if (ctx.visits) ctx.visits.refused(reached.url, ctx.profile, 'challenge');
    throw new WaymarkError('NAVIGATION_FAILED', `${new URL(url).origin} answered with a challenge. Challenges are yours to solve, so the run stopped in phase "${ctx.phase}"; nothing more was done.`, { reason: 'CHALLENGE', url });
  }
  checkOrigin(reached.url, ctx);
}

const itemKey = (item: unknown) => createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 16);

async function forEach(step: Extract<RecipeStep, { kind: 'forEach' }>, ctx: StepContext, path: string): Promise<void> {
  const items = ctx.scope.inputs[step.in.slice(7)];
  if (!Array.isArray(items)) throw new WaymarkError('USAGE', `${step.in} is no list in this run.`, { reason: 'FOREACH_INPUT' });
  const { record } = ctx, key = listKey(ctx.phase, path), done = new Set(record.progress[key] ?? []), taking = record.taking ??= {};
  for (const { index, item, id } of inTurn(items.map((item, index) => ({ index, item, id: itemKey(item) })), record.before?.[key])) {
    if (done.has(id)) continue;
    taking[key] = id;
    ctx.checkpoint();
    ctx.scope[step.as] = filledItem(ctx.recipe.inputs.properties[step.in.slice(7)], item);
    ctx.scope.index = index;
    await runSteps(step.steps, ctx, `${path}.${index}`);
    delete taking[key];
    (record.progress[key] ??= []).push(id);
    ctx.checkpoint();
  }
  delete ctx.scope[step.as];
}

/** Steps that act and their value, filled in. */
async function act(step: Extract<RecipeStep, { kind: ActKind | 'upload' }>, ctx: StepContext): Promise<void> {
  if (step.kind === 'upload') {
    const filled = fillDeep(step.files, ctx.scope), files = (Array.isArray(filled) ? filled : [filled]).map(String);
    await withWays(step.target, ctx, way => ctx.page.upload(way, files, timeLeft(ctx, step.timeoutMs ?? 600_000)));
  } else if (step.kind === 'press') {
    if (step.target) await withWays(step.target, ctx, way => ctx.page.act('press', way, step.key, timeLeft(ctx)));
    else await ctx.page.act('press', undefined, step.key, timeLeft(ctx));
  } else {
    const value = 'value' in step ? String(fillDeep(step.value, ctx.scope)) : undefined;
    await withWays(step.target, ctx, way => ctx.page.act(step.kind, way, value, timeLeft(ctx, step.timeoutMs), 'content' in step && step.content));
  }
  // A click can take the tab to another site: the run stops before it does anything there.
  checkOrigin(await ctx.page.url(), ctx);
}

export async function runSteps(steps: RecipeStep[], ctx: StepContext, path = 's'): Promise<void> {
  for (const [index, step] of steps.entries()) {
    timeLeft(ctx);
    const here = `${path}${index}`;
    switch (step.kind) {
      case 'navigate': await navigate(String(fillTemplate(step.url, ctx.scope)), ctx); break;
      case 'wait': {
        // In parts, because no timer lasts longer than 24.8 days; the budget of the phase ends it either way.
        for (const end = Date.now() + step.ms; Date.now() < end;) await sleep(Math.min(end - Date.now(), timeLeft(ctx, step.ms)), ctx.signal);
        break;
      }
      case 'waitUntil': await waitUntil(step.until, ctx, step.timeoutMs); break;
      case 'if': await runSteps(await holds(step.when, ctx) ? step.then : step.else ?? [], ctx, `${here}.i`); break;
      case 'repeat': await repeat(step, ctx, here); break;
      case 'forEach': await forEach(step, ctx, here); break;
      case 'read': {
        const state = await probe(step.target, ctx);
        ctx.scope.vars[step.into] = !state.found ? undefined : step.property === 'checked' ? state.checked : step.property === 'text' ? state.text : state.value ?? state.text;
        break;
      }
      case 'readList': ctx.scope.vars[step.into] = await ctx.readList(step, ctx); break;
      case 'collect': await ctx.collect(step, ctx); break;
      case 'program': await ctx.program(step, ctx); break;
      case 'fail': throw new WaymarkError('USAGE', `${String(fillTemplate(step.message, ctx.scope))} (phase "${ctx.phase}"). Nothing more was done.`, { reason: 'RECIPE_FAILED', phase: ctx.phase });
      default: await act(step, ctx);
    }
  }
}

/** At most `times` rounds; `until` ends it early, and when it never holds the step fails with the condition named. */
async function repeat(step: Extract<RecipeStep, { kind: 'repeat' }>, ctx: StepContext, here: string): Promise<void> {
  for (let round = 0; round < step.times; round++) {
    if (step.until && await holds(step.until, ctx)) return;
    await runSteps(step.steps, ctx, `${here}.r`);
  }
  if (step.until && !await holds(step.until, ctx)) throw new WaymarkError('TIMEOUT', `${describe(step.until)} still did not hold after ${step.times} rounds in phase "${ctx.phase}". Nothing more was done.`, { reason: 'REPEAT_UNTIL', phase: ctx.phase });
  note(ctx.record, `repeat in ${ctx.phase}: ${step.times} rounds`);
}
