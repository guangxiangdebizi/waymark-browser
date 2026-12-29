import { usage } from '../../errors.js';
import type { BatchResult, BatchStep, BatchStepResult } from '../Batch.js';
import type { ExpectReport, ExpectSpec } from '../Expect.js';
import { isPattern } from '../runtimeHelpers.js';
import { stateOf, stepWords, type DeclarativeScript, type FormFactor, type ScriptInput, type ScriptState } from './script.js';

export type InputValues = Record<string, string | number | boolean>;

const SLOT = /\{\{([\p{L}\p{N}_]{1,48})\}\}/gu;
const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

function eachText(value: unknown, change: (text: string, path: string) => string, path = ''): unknown {
  if (typeof value === 'string') return change(value, path);
  if (Array.isArray(value)) return value.map((item, i) => eachText(item, change, `${path}.${i}`));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, eachText(item, change, path ? `${path}.${name}` : name)]));
  return value;
}

export function slotsIn(value: unknown): Set<string> {
  const names = new Set<string>();
  eachText(value, text => { for (const hit of text.matchAll(SLOT)) names.add(hit[1]); return text; });
  return names;
}

/** The inputs of steps written by hand: one for each `{{name}}`, of the kind it had before if there was one. */
export function inputsOf(steps: readonly BatchStep[], earlier: readonly ScriptInput[] = []): ScriptInput[] {
  const kindFor = (step: BatchStep): ScriptInput['kind'] => step.kind === 'select' ? 'choice' : 'text';
  const found = new Map<string, ScriptInput>();
  for (const step of steps) for (const name of slotsIn(step)) if (!found.has(name)) found.set(name, earlier.find(item => item.name === name) ?? { name, kind: kindFor(step), required: true });
  return [...found.values()];
}

/** An address holds a value encoded, and a check of an address may find it encoded in more than one way. */
function written(value: string, path: string, template: string): string {
  if (path === 'url') return encodeURIComponent(value);
  if (path === 'expect.url' && isPattern(template.replace(SLOT, 'x'))) return `(?:${[...new Set([encodeURIComponent(value), encodeURI(value), value])].map(escapeRegex).join('|')})`;
  return value;
}

export interface BoundScript { steps: BatchStep[]; /** For each step, its place in the script: a step whose optional input was left out is not there. */ from: number[]; end?: ExpectSpec }

/** Puts the values into the steps. Nothing has been sent yet when it refuses. */
export function bindInputs(script: Pick<DeclarativeScript, 'name' | 'steps' | 'inputs' | 'end'>, given: InputValues = {}): BoundScript {
  const inputs = script.inputs ?? [], names = inputs.map(input => input.name);
  const known = inputs.map(({ name, kind, required, label }) => ({ name, kind, required, ...(label ? { label } : {}) }));
  const strange = Object.keys(given).filter(name => !names.includes(name));
  if (strange.length) throw usage(`Script "${script.name}" has no input ${strange.join(', ')}. ${names.length ? `Its inputs: ${names.join(', ')}.` : 'It takes none.'} Nothing was run.`);
  const missing = inputs.filter(input => input.required && given[input.name] === undefined).map(input => input.name);
  if (missing.length) {
    const error = usage(`Script "${script.name}" needs a value for ${missing.join(', ')}. Nothing was run.`, { action: 'run', name: script.name, inputs: Object.fromEntries(missing.map(name => [name, '...'])) });
    Object.assign(error.data, { missing, inputs: known });
    throw error;
  }
  const fill = <T>(value: T) => eachText(value, (text, path) => text.replace(SLOT, (slot, name: string) => given[name] === undefined ? slot : written(String(given[name]), path, text))) as T;
  const usable = script.steps.map((step, at) => ({ step, at })).filter(({ step }) => [...slotsIn(step)].every(name => !names.includes(name) || given[name] !== undefined));
  return { steps: usable.map(({ step }) => fill(step)), from: usable.map(({ at }) => at), ...(script.end ? { end: fill({ expect: script.end }).expect } : {}) };
}

/** Codes that say that the page is not the one the script knows. All others come from people, limits or the connection. */
const PAGE_CODES = new Set(['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET', 'STALE_REF', 'TARGET_DRIFT', 'UNSUPPORTED']);
export type Verdict = 'reached' | 'carried_out' | 'diverged' | 'interrupted';

export function verdictOf(run: BatchResult, end: ExpectReport | undefined, budgetMs: number): Verdict {
  const failed = run.steps.find(step => !step.ok);
  if (!run.ok && failed) {
    if (failed.challenge) return 'interrupted';
    if (!failed.code || PAGE_CODES.has(failed.code)) return 'diverged';
    // A control that never became ready is the page's; time that ran out is not.
    return failed.code === 'TIMEOUT' && !failed.dispatched && run.elapsedMs < budgetMs ? 'diverged' : 'interrupted';
  }
  return end ? end.passed ? 'reached' : 'diverged' : 'carried_out';
}

/** Trust follows the last run that decided something. One that a person or a limit ended decides nothing. */
export function stateAfter(state: ScriptState, verdict: Verdict): ScriptState {
  if (verdict === 'interrupted') return state;
  if (verdict === 'diverged') return 'suspect';
  if (verdict === 'reached') return 'validated';
  return state === 'suspect' ? 'draft' : state;
}

/** Only a script with an end state can show that it works, so only that is held back until it has. */
export const refusesToRun = (script: DeclarativeScript): boolean => stateOf(script) === 'suspect' && Boolean(script.end);
export const wantsValidation = (script: DeclarativeScript): boolean => stateOf(script) === 'draft' && Boolean(script.end);

function whyFailed(step: BatchStepResult): string {
  if (step.error) return step.error;
  const missed = step.expect?.checks.find(check => !check.passed);
  if (missed) return `expected ${missed.kind} did not show${missed.actual ? `; it is ${missed.actual}` : ''}`;
  if (step.challenge) return 'the site shows a challenge';
  return step.evidence?.problems?.length ? 'the page does not hold the value that was put in' : 'the step did not have its effect';
}

/** How much of the step that failed had reached the page: what decides whether it may be repeated. */
function sentOf(step: BatchStepResult): 'none' | 'all' | 'unknown' {
  if (step.dispatched) return step.dispatched === 'none' || step.dispatched === 'all' ? step.dispatched : 'unknown';
  if (step.outcome || step.expect) return 'all';
  return step.code && ['TARGET_NOT_FOUND', 'AMBIGUOUS_TARGET', 'STALE_REF', 'TARGET_DRIFT'].includes(step.code) ? 'none' : 'unknown';
}

export interface Departure {
  step: number | 'end';
  do: string;
  reason: string;
  sent?: 'none' | 'all' | 'unknown';
}

/** Where the run left the way and what is left to do, with `{{name}}` for the values: the caller has them. */
export function departureOf(script: DeclarativeScript, bound: BoundScript, run: BatchResult, end: ExpectReport | undefined): { divergedAt: Departure; remaining: BatchStep[] } | undefined {
  const failed = run.steps.find(step => !step.ok);
  if (failed) {
    const at = bound.from[failed.step];
    return { divergedAt: { step: at, do: stepWords(script.steps[at]), reason: whyFailed(failed), sent: sentOf(failed) }, remaining: script.steps.slice(at) };
  }
  if (!end || end.passed) return undefined;
  const missed = end.checks.filter(check => !check.passed).map(check => check.kind).join(', ');
  return { divergedAt: { step: 'end', do: 'reach the end state', reason: `every step was carried out, but the end state (${missed}) did not show`, sent: 'all' }, remaining: [] };
}

export function adviceFor(script: DeclarativeScript, verdict: Verdict, departure: Departure | undefined, page: number | undefined): string | undefined {
  if (!departure || (verdict !== 'diverged' && verdict !== 'interrupted')) return undefined;
  const where = page === undefined ? '' : ` on page ${page}`;
  if (departure.step === 'end') return `Look${where} before anything is repeated: the work may have been done. If it was, the end state is out of date: save the script with another expect.`;
  const done = departure.step === 0 ? 'No step was carried out' : `The steps before step ${departure.step} were carried out`;
  const sent = departure.sent === 'none' ? 'and nothing was sent for it' : 'and it may have reached the page, so look before repeating it';
  const then = verdict === 'interrupted' ? 'The script is as trusted as before.' : `Then save the corrected steps, or synthesize again${script.end ? '; the script runs again once validate has passed' : ''}.`;
  return `${done}, ${sent}. Go on from step ${departure.step}${where} yourself, see remaining. ${then}`;
}

export function otherScreen(made: FormFactor | undefined, now: FormFactor | undefined): string | undefined {
  if (!made || !now || made.pointer === now.pointer && Math.abs(made.width - now.width) <= made.width / 4) return undefined;
  const words = (view: FormFactor) => `${view.width}x${view.height} with a ${view.pointer} pointer`;
  return `The script was last seen working on a screen of ${words(made)}; this one is ${words(now)}.`;
}
