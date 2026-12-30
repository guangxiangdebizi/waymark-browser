import type { Page } from 'playwright-core';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { BatchStep } from '../browser/Batch.js';
import { bindInputs } from '../browser/scripts/replay.js';
import type { PageRef } from '../browser/PageRef.js';
import { stillStands } from '../browser/perception/readOutcome.js';
import type { DeclarativeScript } from '../browser/scripts/script.js';
import { throwIfUserAborted } from '../core/abortRegistry.js';
import { WaymarkError } from '../errors.js';
import { sampleLogNormalMs, type PluginRuntime } from '../ecosystem/PluginRuntime.js';
import { DEFAULT_PROFILE } from '../profiles.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { asScheduledTask, pushbackReason } from './browser.js';
import { offlineBy } from './failure.js';
import { isRecipe, type ModuleJob } from './plan.js';
import { RecipeFailure, recipePlans } from './recipePlans.js';
import type { Draft } from './held.js';
import type { RunTrigger } from './trigger.js';
import type { RunVisits } from './visits.js';
import { whyOf, type Why } from './why.js';

/** Runs the module of a plan. What it returns and the hash of the code that ran. `folder`: where it may write files, made when asked for. `trigger`: what set it off, where that was no clock. */
export type RunModule = (plan: ModuleJob, visits: RunVisits, signal: AbortSignal, deadline: number, folder: () => string, trigger: RunTrigger) => Promise<{ value: unknown; moduleHash: string; /** A recipe that stopped at its draft for a person (held.ts). */ draft?: Draft }>;

/**
 * What a module says about its next run, beside its rows: `done`, its work is finished for good; `next`, nothing new can
 * be there before; `more`, it stopped with work left.
 */
export function afterwards(value: unknown): { done?: true; more?: true; next?: string } {
  const { done, more, next } = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as { done?: unknown; more?: unknown; next?: unknown };
  const at = typeof next === 'string' || typeof next === 'number' || next instanceof Date ? new Date(next).getTime() : NaN;
  return { ...(done === true ? { done } : {}), ...(more === true ? { more } : {}), ...(Number.isFinite(at) ? { next: new Date(at).toISOString() } : {}) };
}

/** Why a module run failed, for its record: the module's own words, and the code of an error Waymark made. */
export function moduleFailure(error: unknown): { message: string; code?: string; why?: Why; netError?: string; recipeRun?: string } {
  const text = error instanceof Error ? error.message || error.name : String(error), netError = offlineBy(error);
  const code = netError ? 'OFFLINE' : error instanceof WaymarkError ? error.data.reason ?? error.code : (error as { code?: unknown } | null | undefined)?.code;
  return { message: text.slice(0, 1000), ...(typeof code === 'string' ? { code } : {}), ...(!netError && whyOf(error) ? { why: whyOf(error) } : {}), ...(netError ? { netError } : {}), ...(error instanceof RecipeFailure ? { recipeRun: error.recipeRun } : {}) };
}

type Reply = { page?: unknown; pageId?: unknown; id?: unknown; url?: unknown; final?: unknown; after?: { url?: string }; httpStatus?: unknown; outcome?: string; challenge?: unknown; evidence?: { httpStatus?: unknown }; steps?: Array<{ challenge?: unknown }> };
const pageIn = (reply: Reply) => [reply.page, reply.pageId, reply.id].find((id): id is number => typeof id === 'number');

/**
 * The runtime a scheduled module works with: the real one, whose navigations wait for their turn on a site and whose
 * answers are looked at for a refusal. Everything else is passed on as it is. `getPage` and `livePage` give a page whose
 * own `goto` keeps to the same rules; what the module does with the browser behind it is beyond them.
 */
/** The calls that look at the page as it is and may answer with a challenge (#222). tests/issue_222_regression.test.ts holds the list to the runtime. */
export const LOOKS = ['evaluate', 'snapshot', 'grepSource', 'diff', 'screenshot', 'pdf', 'wait'] as const satisfies ReadonlyArray<keyof BrowserRuntime>;

export function pacedRuntime(runtime: BrowserRuntime, visits: RunVisits, signal: AbortSignal, pause: () => number): BrowserRuntime {
  let current: number | undefined;
  const profileOf = async (ref: unknown, profile?: string) => {
    const id = typeof ref === 'number' ? ref : current;
    return profile ?? (id === undefined ? DEFAULT_PROFILE : await runtime.profileOf(id));
  };
  const enter = async (urls: unknown[], profile: string) => { for (const url of urls) if (typeof url === 'string') await visits.enter(url, profile, pause()); };
  /** Runs a call and looks at what the site said, in the reply or in the error. */
  const judged = async (asked: string | undefined, profile: string, work: () => Promise<unknown>, opens = false) => {
    const judge = (reply: Reply) => {
      const reason = pushbackReason({ httpStatus: reply.httpStatus ?? reply.evidence?.httpStatus, outcome: reply.outcome, challenge: [reply.challenge, ...(reply.steps ?? []).map(step => step.challenge)].find(stillStands) });
      if (!reason) return;
      const at = [reply.final, reply.after?.url, reply.url, asked, runtime.pageLocation(pageIn(reply) ?? current ?? 0).origin].find((url): url is string => typeof url === 'string' && /^https?:/i.test(url));
      if (at) visits.refused(at, profile, reason);
    };
    let reply: Reply;
    try { reply = (await (opens ? visits.alone(profile, work) : work()) ?? {}) as Reply; }
    catch (error) { if (error instanceof WaymarkError) judge(error.data as Reply); throw error; }
    current = pageIn(reply) ?? current;
    judge(reply);
    return reply;
  };
  const navigates = (steps: BatchStep[] | undefined) => (steps ?? []).filter(step => step.kind === 'navigate').map(step => step.url);
  const pagePaced = (id: number, page: Page): Page => {
    const goto: Page['goto'] = async (url, options) => {
      const profile = await runtime.profileOf(id);
      await enter([url], profile);
      const response = await visits.alone(profile, () => page.goto(url, options)), reason = pushbackReason({ httpStatus: response?.status() });
      if (reason) visits.refused(page.url(), profile, reason);
      return response;
    };
    return standIn(page, { goto });
  };

  const calls: Calls<BrowserRuntime> = {
    async navigateAction(ref, action, url, options) {
      const profile = options?.newTab ? options.profile ?? DEFAULT_PROFILE : await profileOf(ref, options?.profile);
      if (action === 'url') await enter([url], profile);
      return await judged(url, profile, () => runtime.navigateAction(ref, action, url, options), action === 'url');
    },
    async read(ref, limit, format, options) {
      const profile = options?.newTab ? options.profile ?? DEFAULT_PROFILE : await profileOf(ref, options?.profile);
      await enter([options?.url], profile);
      return await judged(options?.url, profile, () => runtime.read(ref, limit, format, options), Boolean(options?.url));
    },
    async tabs(action, ref, url, options) {
      if (action !== 'new') return await runtime.tabs(action, ref, url, options);
      const profile = options?.profile ?? DEFAULT_PROFILE;
      await enter([url], profile);
      return await judged(url, profile, () => runtime.tabs(action, ref, url, options), Boolean(url));
    },
    async batch(input) {
      const profile = await profileOf(input.page);
      const opened = navigates(input.steps);
      await enter(opened, profile);
      return await judged(undefined, profile, () => runtime.batch(input), opened.length > 0);
    },
    async manageScripts(input) {
      if (input.action !== 'run' && input.action !== 'validate') return await runtime.manageScripts(input);
      const { script } = await runtime.manageScripts({ action: 'get', name: input.name }) as { script: DeclarativeScript };
      const profile = await profileOf(input.page);
      const opened = navigates(bindInputs(script, input.inputs).steps);
      await enter(opened, profile);
      return await judged(undefined, profile, () => runtime.manageScripts(input) as Promise<unknown>, opened.length > 0);
    },
    async act(input) { return await judged(undefined, await profileOf(input.page), () => runtime.act(input)); },
    async extract(ref, request, options) { return await calls.read!(ref, undefined, 'text', { ...options, extract: request }); },
    ...Object.fromEntries(LOOKS.map(name => [name, async (ref: PageRef | undefined, ...more: unknown[]) =>
      await judged(undefined, await profileOf(ref), () => (runtime[name] as (...args: unknown[]) => Promise<unknown>)(ref, ...more))])),
    async getPage(id) { return pagePaced(id, await runtime.getPage(id)); },
    livePage(id) { return pagePaced(id, runtime.livePage(id)); },
    async waitOn(id, work) { return await runtime.waitOn(id, async page => work(pagePaced(id, page))); }
  };
  return standIn(runtime, calls, () => throwIfUserAborted(signal));
}

type Calls<T> = Partial<Record<keyof T, (...args: any[]) => unknown>>;
/** `target` with some methods replaced; the rest runs on `target` itself. `before` precedes every call. */
function standIn<T extends object>(target: T, calls: Calls<T>, before?: () => void): T {
  return new Proxy(target, {
    get(_target, key) {
      const own = Object.hasOwn(calls, key) ? calls[key as keyof T] : undefined, value: unknown = own ?? Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { before?.(); return own ? own(...args) : Reflect.apply(value, target, args); };
    }
  });
}

export function createModuleRunner(runtime: BrowserRuntime, plugins: PluginRuntime, tasks?: TaskStore): RunModule {
  return async (plan, visits, signal, deadline, folder, trigger) => {
    // A recipe is Waymark's own declarative work, run by the recipe runner as a task of its own (#94).
    if (isRecipe(plan)) return await asScheduledTask(runtime, tasks, plan, signal, { transport: 'schedule', step: 'schedule.recipe', short: ({ draft }) => draft !== undefined }, () => recipePlans().run(plan, visits, signal, deadline, folder, trigger));
    // Hashed and compared with the trusted hashes for every run: a file changed since then stops here.
    const workflow = await plugins.trustedModule(plan.module);
    visits.made.module = { id: plan.module, sha256: workflow.module!.sha256 };
    const pause = () => sampleLogNormalMs(workflow.manifest.guardrails?.dwellMsRange);
    // The person's safety settings hold for the module as they do for an agent: it is code, not one of Waymark's own recipes.
    const value = await asScheduledTask(runtime, tasks, plan, signal, { transport: 'schedule', step: 'schedule.module' },
      () => plugins.runModule(workflow, { runtime: pacedRuntime(runtime, visits, signal, pause), signal, deadline, folder, ...trigger }));
    return { value, moduleHash: workflow.module!.sha256 };
  };
}

/** Refuses a plan whose module could not run: unknown, not code, or not trusted. */
export async function checkModule(plugins: PluginRuntime, id: string): Promise<void> { await plugins.trustedModule(id); }

/** The workflows a schedule can run, for the editor. An untrusted one is listed, so that the person learns why it cannot be chosen. */
export async function listModules(plugins: PluginRuntime): Promise<Array<{ id: string; description: string; trusted: boolean }>> {
  const found = plugins.scan().plugins.filter(manifest => manifest.module);
  return await Promise.all(found.map(async ({ id, description }) => ({ id, description, trusted: await plugins.trustedModule(id).then(() => true, () => false) })));
}
