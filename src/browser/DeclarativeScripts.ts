import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { join } from 'node:path';
import type { AuditLog } from '../audit/AuditLog.js';
import { usage, WaymarkError } from '../errors.js';
import { checkStepKeys, dropUnknownStepKeys, type BatchInput, type BatchResult, type BatchStep } from './Batch.js';
import type { ExpectReport, ExpectSpec } from './Expect.js';
import type { PageRef } from './PageRef.js';
import { USUAL_RUNS } from './scripts/align.js';
import { induce, INDUCTION_VERSION } from './scripts/induce.js';
import { adviceFor, bindInputs, departureOf, inputsOf, otherScreen, refusesToRun, stateAfter, verdictOf, wantsValidation, type InputValues, type Verdict } from './scripts/replay.js';
import { stateOf, type DeclarativeScript, type ScriptState } from './scripts/script.js';
import { knownRuns, othersIn, sourceRuns } from './scripts/sources.js';

export type { DeclarativeScript };

const VALID_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_KINDS = new Set<BatchStep['kind']>([
  'scroll', 'hover', 'wait', 'wait_jitter', 'click', 'fill', 'type', 'press', 'select', 'drag', 'navigate', 'snapshot', 'read'
]);
const END_KEYS = new Set(['url', 'title', 'text', 'noText', 'selector', 'timeoutMs']);
function assertEnd(end: ExpectSpec): ExpectSpec {
  const wrong = Object.entries(end).filter(([key, value]) => !END_KEYS.has(key) || typeof value !== (key === 'timeoutMs' ? 'number' : 'string')).map(([key]) => key);
  if (wrong.length) throw usage(`expect does not take ${wrong.join(', ')}. It takes url, title, text, noText or selector, and timeoutMs.`, { expect: { text: 'Order saved' } });
  return end;
}

const KEPT_VALIDATIONS = 5;
/** So much of a single run is copied: nothing tells where in a long session the task began. */
const COPIED_STEPS = 24;
const DEFAULT_BUDGET_MS = 30_000;

function assertScriptName(name: string): string {
  if (!VALID_NAME.test(name)) throw usage('Script name must match ^[a-zA-Z0-9_-]{1,64}$.');
  return name;
}

function assertSafeSteps(steps: BatchStep[]): BatchStep[] {
  if (!Array.isArray(steps) || !steps.length) throw usage('Declarative scripts require at least one step.');
  const cleaned = steps.map((step, i) => {
    if (!step || typeof step !== 'object' || !ALLOWED_KINDS.has(step.kind)) {
      throw usage(`Invalid step ${i}: unsupported kind "${String((step as any)?.kind ?? '')}".`);
    }
    const clean = { ...step } as Record<string, unknown>;
    delete clean.script;
    delete clean.eval;
    return clean as unknown as BatchStep;
  });
  checkStepKeys(cleaned);
  return cleaned;
}

/**
 * File-backed store of reusable step sequences, induced from past runs or saved by hand. It holds steps, the names of
 * their inputs and how far each script can be trusted; no value that a run was given (docs/scripts.md).
 */
export class DeclarativeScriptStore {
  private path: string;

  constructor(auditDir: string) {
    this.path = join(auditDir, 'declarative-scripts.json');
  }

  private readAll(): Record<string, DeclarativeScript> {
    if (!existsSync(this.path)) return {};
    try { return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, DeclarativeScript>; } catch { return {}; }
  }

  private writeAll(map: Record<string, DeclarativeScript>): void {
    atomicWriteFileSync(this.path, JSON.stringify(map, null, 2));
  }

  list(): DeclarativeScript[] {
    return Object.values(this.readAll()).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): DeclarativeScript | undefined {
    return this.readAll()[assertScriptName(name)];
  }

  require(name: string): DeclarativeScript {
    const found = this.get(name);
    if (!found) throw new WaymarkError('TARGET_NOT_FOUND', `No saved script named "${name}".`);
    return found;
  }

  /** Replaces the steps. What was known of the script's runs is about other steps, so it starts as a draft. */
  save(input: Pick<DeclarativeScript, 'name' | 'steps'> & Partial<Pick<DeclarativeScript, 'description' | 'synthesizedFrom' | 'inputs' | 'end' | 'history'>>): DeclarativeScript {
    const name = assertScriptName(input.name);
    const steps = assertSafeSteps(input.steps);
    const all = this.readAll();
    const now = new Date().toISOString();
    const inputs = input.inputs ?? inputsOf(steps, all[name]?.inputs);
    const record: DeclarativeScript = {
      name,
      ...(input.description ? { description: input.description } : {}),
      steps,
      createdAt: all[name]?.createdAt ?? now,
      updatedAt: now,
      ...(input.synthesizedFrom ? { synthesizedFrom: input.synthesizedFrom } : {}),
      ...(inputs.length ? { inputs } : {}),
      ...(input.end ? { end: input.end } : {}),
      state: 'draft',
      history: input.history ?? { by: 'hand' }
    };
    all[name] = record;
    this.writeAll(all);
    return record;
  }

  /** Writes down what a run showed. A script that was changed or deleted while it ran keeps what it has now. */
  settle(ran: DeclarativeScript, state: ScriptState, outcome: Partial<Pick<DeclarativeScript, 'formFactor'>> & { ok: boolean; decided: boolean; step?: number | 'end'; reason?: string }): void {
    const all = this.readAll(), kept = all[ran.name];
    if (!kept || kept.updatedAt !== ran.updatedAt || !outcome.decided) return;
    const at = new Date().toISOString(), history = kept.history ?? { by: 'hand' as const };
    const validations = kept.end ? [...history.validations ?? [], { at, ok: outcome.ok, ...(outcome.step === undefined ? {} : { step: outcome.step }) }].slice(-KEPT_VALIDATIONS) : history.validations;
    all[ran.name] = {
      ...kept,
      ...(state === 'unknown' ? {} : { state }),
      ...(outcome.ok && outcome.formFactor ? { formFactor: outcome.formFactor } : {}),
      history: { ...history, ...(validations ? { validations } : {}), ...(outcome.ok ? { lastSuccess: at } : { lastFailure: { at, step: outcome.step ?? 'end', reason: outcome.reason ?? 'unknown' } }) }
    };
    this.writeAll(all);
  }

  remove(name: string): boolean {
    const safe = assertScriptName(name);
    const all = this.readAll();
    if (!all[safe]) return false;
    delete all[safe];
    this.writeAll(all);
    return true;
  }
}

export interface ManageScriptsInput {
  action: 'list' | 'get' | 'save' | 'delete' | 'synthesize' | 'validate' | 'run';
  name?: string;
  description?: string;
  steps?: BatchStep[];
  /** synthesize: the sessions that did the task, one or more. */
  session?: string | string[];
  /** run, validate: a value for each input. */
  inputs?: InputValues;
  /** save, synthesize: the end state that shows success. */
  expect?: ExpectSpec;
  page?: PageRef;
  budgetMs?: number;
}

interface ScriptRuntime {
  batch(input: BatchInput): Promise<BatchResult>;
  tabs(action: 'new', page: undefined, url: undefined, options: { profile?: string }): Promise<unknown>;
  profileOf(page: number): Promise<string>;
  readonly taskSettings?: { forbidCrossTask?: boolean };
}

const present = (script: DeclarativeScript) => ({ ...script, state: stateOf(script) });

async function synthesize(store: DeclarativeScriptStore, audit: AuditLog, runtime: ScriptRuntime, input: ManageScriptsInput) {
  const named = input.session === undefined ? undefined : [input.session].flat();
  const { runs: all, left } = knownRuns((await sourceRuns(audit, named, runtime.taskSettings?.forbidCrossTask ?? false)).filter(run => run.steps.length));
  // A session may have done the task a hundred times: the latest show it, and as many as the caller named sessions.
  const found = all.slice(-Math.max(USUAL_RUNS, named?.length ?? 0));
  if (!found.length) throw usage('No replayable successful steps found in the audit ledger.');
  // A single run is copied: its last steps, as there is nothing to tell what mattered. save takes as many as one likes.
  const runs = found.length > 1 ? found : found.map(run => ({ ...run, steps: run.steps.slice(-COPIED_STEPS) })), before = found[0].steps.length - runs[0].steps.length;
  const { steps, inputs, end: seen, dropped: single } = induce(runs, audit), dropped = [...left, ...single], end = input.expect ? assertEnd(input.expect) : seen;
  const sessions = [...new Set(runs.map(run => run.session))], session = sessions.at(-1)!, profile = runs.at(-1)!.profile;
  const signature = steps.map(step => step.kind).join(' > '), others = othersIn(runs);
  const saved = input.name ? store.save({
    name: input.name, description: input.description ?? `Distilled from ${signature}`.slice(0, 200), steps, inputs, end, synthesizedFrom: session,
    history: { by: `induction/${INDUCTION_VERSION}`, sources: sessions, ...(profile ? { profile } : {}) }
  }) : undefined;
  const next = [
    ...(others.length ? [`Not only your own work is in it: ${others.map(other => `${other.agent} (session ${other.session}, ${other.runs} ${other.runs === 1 ? 'run' : 'runs'})`).join(', ')}.`] : []),
    ...(before ? [`These are the last ${COPIED_STEPS} steps of the run; the ${before} before them were left out. save takes any number of steps.`] : []),
    ...(runs.length === 1 ? ['Made from one run, so what was special about that run is fixed in the steps. Do the task once more with other values, or name more sessions.'] : []),
    end ? 'A draft: its first run is on a new tab, does the work for real with the inputs you give, and checks the end state.' : 'Nothing in the runs shows success. Pass expect with what the page shows when the work is done, so that the script can be validated.'
  ].join(' ');
  return { session, sessions, runs: runs.length, signature, steps, inputs, ...(end ? { end } : {}), state: 'draft' as const, ...(others.length ? { others } : {}), ...(dropped.length ? { dropped } : {}), ...(saved ? { saved: { name: saved.name, state: saved.state } } : {}), next };
}

const startsItself = (script: DeclarativeScript) => script.steps[0]?.kind === 'navigate';

/** A page that no earlier run has touched, with the sign-ins that the script was made with. */
async function freshPage(runtime: ScriptRuntime, script: DeclarativeScript, page: PageRef | undefined): Promise<number> {
  const profile = typeof page === 'number' ? await runtime.profileOf(page) : script.history?.profile;
  const { id } = await runtime.tabs('new', undefined, undefined, { profile }) as { id: number };
  return id;
}

async function replay(store: DeclarativeScriptStore, audit: AuditLog, runtime: ScriptRuntime, input: ManageScriptsInput, script: DeclarativeScript) {
  const { steps, ignored } = dropUnknownStepKeys(script.steps), validating = input.action === 'validate' || wantsValidation(script);
  const bound = bindInputs({ ...script, steps }, input.inputs);
  if (input.action === 'validate' && !script.end) throw usage(`Script "${script.name}" has no end state to validate against. Save it with expect: what the page shows when the work is done.`);
  if (input.action === 'validate' && !startsItself(script) && input.page === undefined) throw usage(`Script "${script.name}" does not open an address itself. Name the page to validate it on.`);
  const budgetMs = input.budgetMs ?? DEFAULT_BUDGET_MS;
  const page = validating && startsItself(script) ? await freshPage(runtime, script, input.page) : input.page;
  const run = await runtime.batch({ page, steps: bound.steps, budgetMs });
  const end = run.ok && bound.end ? (await runtime.batch({ page: run.page, steps: [{ kind: 'wait', ms: 0, expect: bound.end }], budgetMs })).steps[0] : undefined;
  // The check itself can be cut off, and then says nothing about the script.
  const report: ExpectReport | undefined = end?.expect, verdict: Verdict = end && !report ? 'interrupted' : verdictOf(run, report, budgetMs);
  const departure = departureOf(script, bound, run, report), state = stateAfter(stateOf(script), verdict);
  const ok = verdict === 'reached' || verdict === 'carried_out';
  store.settle(script, state, { ok, decided: verdict !== 'interrupted', formFactor: report?.view, step: departure?.divergedAt.step, reason: run.steps.find(step => !step.ok)?.code ?? (departure?.divergedAt.step === 'end' ? 'END_STATE' : 'EFFECT') });
  audit.record({ pageId: run.page, action: 'script.run', status: 'info', detail: { script: script.name, verdict, state, completed: run.completed, total: run.total, ...(departure ? { step: departure.divergedAt.step, handedBack: departure.remaining.length } : {}) } });
  const { steps: results, ...summary } = run, screen = otherScreen(script.formFactor, report?.view);
  // A run that went through has nothing to say about its steps, except where one of them has.
  const notable = ok ? results.filter(step => step.downloadId || step.inputLock || step.challenge || step.fileChooserOpen) : results;
  return {
    script: script.name, ...summary, ok, state, ...(validating ? { validated: verdict === 'reached' } : {}), ...(notable.length ? { steps: notable } : {}),
    ...(report && !report.passed ? { end: report } : {}), ...departure, ...(ok ? {} : { error: departure ? `Step ${departure.divergedAt.step} (${departure.divergedAt.do}): ${departure.divergedAt.reason}` : end?.error ?? 'The end state could not be checked.', next: adviceFor(script, verdict, departure?.divergedAt, run.page) }),
    ...(screen ? { note: screen } : {}), ...(ignored.length ? { ignoredFields: ignored } : {})
  };
}

/** A suspect script is held back before anything is sent. */
function heldBack(script: DeclarativeScript) {
  const failure = script.history?.lastFailure;
  return {
    ok: false, script: script.name, state: 'suspect' as const, completed: 0, total: script.steps.length, ...(failure ? { lastFailure: failure } : {}),
    error: `Script "${script.name}" left its way at its last run${failure ? ` (step ${failure.step}, ${failure.reason})` : ''}. Nothing was run.`,
    next: 'Save the corrected steps or synthesize it again; validate then runs it on a new tab, for real, and checks the end state. Validate alone is enough if the site only had a bad moment.'
  };
}

export async function executeScriptCommand(store: DeclarativeScriptStore, audit: AuditLog, runtime: ScriptRuntime, input: ManageScriptsInput) {
  const name = () => { if (!input.name) throw usage('name is required'); return input.name; };
  if (input.action === 'list') return { scripts: store.list().map(present) };
  if (input.action === 'get') return { script: present(store.require(name())) };
  if (input.action === 'delete') return { ok: true, removed: store.remove(name()) };
  if (input.action === 'synthesize') return await synthesize(store, audit, runtime, input);
  if (input.action === 'save') {
    // The end state belongs to the task and not to the steps, so correcting the steps keeps it.
    const end = input.expect ? assertEnd(input.expect) : store.get(name())?.end;
    return { ok: true, script: present(store.save({ name: name(), description: input.description, steps: input.steps ?? [], ...(end && Object.keys(end).length ? { end } : {}) })) };
  }
  const script = store.require(name());
  return input.action === 'run' && refusesToRun(script) ? heldBack(script) : await replay(store, audit, runtime, input, script);
}
