import { usage } from '../../src/errors.js';
import type { WaitSpec } from '../../src/mcp/normalize.js';
import type { ArmSpec } from './arms.js';
import { ACT_KINDS, BATCH_MAX_STEPS, DIRECT_KEYS, EXPECT_KEYS, KINDS, LIMITS, REF_PATTERN, STEP_KINDS, TARGET_MODIFIERS, type StepKind } from './actionRules.js';
import { exposedParams } from './tools.js';

/**
 * The one action schema (review r5 §2.2): act, every batch step and every replay library step are validated by the
 * same discriminated rules and turned into the runtime's act input by the same function, so a single step and a
 * one-element batch cannot differ. Keys an arm does not expose are refused (tools.ts says which keys exist); this file
 * says what each kind needs and forbids. Nothing is inferred: no implicit run, no empty or multi-field fill.
 */

export type { ActKind, StepKind } from './actionRules.js';
export { ACT_KINDS } from './actionRules.js';
export interface ExpectSpec { text?: string; noText?: string; url?: string; selector?: string; timeoutMs?: number }
export type Target = { ref: string } | { role?: string; name?: string; text?: string; selector?: string; exact?: boolean; nth?: number };
export interface Step { kind: StepKind; target?: Target; value?: string; key?: string; url?: string; ms?: number; expect?: ExpectSpec }

const REF = new RegExp(REF_PATTERN);

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;

function refuseKeys(where: string, raw: Record<string, unknown>, allowed: Set<string>): void {
  const extra = Object.keys(raw).filter(key => !allowed.has(key));
  if (!extra.length) return;
  const hint = extra.includes('fields') ? ' Fill one field per step: {"kind": "fill", "ref": "e4", "value": "..."}; several fields are several steps of a batch.' : '';
  throw usage(`${where} does not take ${extra.join(', ')}.${hint}`);
}

function parseTarget(where: string, raw: Record<string, unknown>): Target | undefined {
  const direct = DIRECT_KEYS.filter(key => raw[key] !== undefined);
  const modifiers = TARGET_MODIFIERS.filter(key => raw[key] !== undefined);
  if (raw.ref !== undefined) {
    if (direct.length || modifiers.length) throw usage(`${where}: target by ref or by ${DIRECT_KEYS.join('/')}, not both.`);
    if (typeof raw.ref !== 'string' || !REF.test(raw.ref)) throw usage(`${where}: ref must look like "e12" (from the latest snapshot).`);
    return { ref: raw.ref };
  }
  if (!direct.length) {
    if (modifiers.length) throw usage(`${where}: ${modifiers.join(' and ')} only refine a direct target (${DIRECT_KEYS.join('/')}).`);
    return undefined;
  }
  for (const key of direct) if (!nonEmpty(raw[key])) throw usage(`${where}: ${key} must be a non-empty string.`);
  if (raw.exact !== undefined && typeof raw.exact !== 'boolean') throw usage(`${where}: exact must be true or false.`);
  if (raw.nth !== undefined && !isInt(raw.nth, 0, LIMITS.nth_max)) throw usage(`${where}: nth must be a whole number from 0.`);
  return Object.fromEntries([...direct, ...modifiers].map(key => [key, raw[key]])) as Target;
}

function parseExpect(where: string, raw: unknown): ExpectSpec {
  if (!isObject(raw)) throw usage(`${where}: expect must be an object.`);
  refuseKeys(`${where} expect`, raw, new Set<string>(EXPECT_KEYS));
  const conditions = ['text', 'noText', 'url', 'selector'].filter(key => raw[key] !== undefined);
  if (!conditions.length) throw usage(`${where}: expect needs one of text, noText, url or selector.`);
  for (const key of conditions) if (!nonEmpty(raw[key])) throw usage(`${where}: expect.${key} must be a non-empty string.`);
  if (raw.timeoutMs !== undefined && !isInt(raw.timeoutMs, 0, LIMITS.expect_timeout_ms_max)) throw usage(`${where}: expect.timeoutMs must be 0 to ${LIMITS.expect_timeout_ms_max}.`);
  return raw as ExpectSpec;
}

/** Validates one act or batch/replay step for an arm. kinds: the kinds allowed at this place. */
export function parseStep(arm: ArmSpec, raw: unknown, where: string, kinds: readonly StepKind[] = STEP_KINDS): Step {
  if (!isObject(raw)) throw usage(`${where} must be an object.`);
  const actOnly = kinds.every(kind => (ACT_KINDS as readonly string[]).includes(kind));
  refuseKeys(where, raw, exposedParams(arm, actOnly ? 'act' : 'step')!);
  if (typeof raw.kind !== 'string' || !kinds.includes(raw.kind as StepKind)) throw usage(`${where}: kind must be one of ${kinds.join(', ')}.`);
  const kind = raw.kind as StepKind, need = KINDS[kind];
  const target = parseTarget(where, raw);
  if (need.target === 'required' && !target) throw usage(`${where}: ${kind} needs a target (ref${arm.directTarget ? ', or role/name/text/selector' : ''}).`);
  if (need.target === 'forbidden' && target) throw usage(`${where}: ${kind} takes no target.`);
  const step: Step = { kind, ...(target ? { target } : {}) };
  for (const field of ['value', 'key', 'url'] as const) {
    if (raw[field] === undefined) { if (need[field] === 'required') throw usage(`${where}: ${kind} needs ${field}.`); continue; }
    if (need[field] === 'forbidden') throw usage(`${where}: ${kind} does not take ${field}.`);
    if (typeof raw[field] !== 'string' || (field !== 'value' && !nonEmpty(raw[field]))) throw usage(`${where}: ${field} must be a ${field === 'value' ? '' : 'non-empty '}string.`);
    step[field] = raw[field] as string;
  }
  if (raw.ms === undefined) { if (need.ms === 'required') throw usage(`${where}: ${kind} needs ms.`); }
  else if (need.ms === 'forbidden') throw usage(`${where}: ${kind} does not take ms.`);
  else if (!isInt(raw.ms, 0, LIMITS.wait_ms_max)) throw usage(`${where}: ms must be 0 to ${LIMITS.wait_ms_max}.`);
  else step.ms = raw.ms as number;
  if (raw.expect !== undefined) {
    if (!need.expect) throw usage(`${where}: expect is checked after act kinds only, not after ${kind}.`);
    step.expect = parseExpect(where, raw.expect);
  }
  return step;
}

export type ParsedCall =
  | { tool: 'act' | 'batch' | 'navigate'; steps: Step[] }
  | { tool: 'replay'; action: 'list' } | { tool: 'replay'; action: 'run'; name: string; params: Record<string, string> }
  | { tool: 'snapshot'; since?: string }
  | { tool: 'read'; limit?: number; offset?: number; ifNoneMatch?: string }
  | { tool: 'wait'; spec: WaitSpec }
  | { tool: 'done'; status: 'completed' | 'gave_up'; answer: string | null };

/** Validates a whole tool call for an arm: unknown tools and parameters, per-tool rules, every step. */
export function parseCall(arm: ArmSpec, tool: string, args: unknown): ParsedCall {
  const allowed = exposedParams(arm, tool);
  if (!allowed) throw usage(`Unknown tool "${tool}".`);
  if (!isObject(args)) throw usage('Tool arguments must be a JSON object.');
  refuseKeys(tool, args, allowed);
  switch (tool) {
    case 'act': return { tool, steps: [parseStep(arm, args, 'act', ACT_KINDS)] };
    case 'navigate': return { tool, steps: [parseStep(arm, { kind: 'navigate', url: args.url }, 'navigate', ['navigate'])] };
    case 'batch': {
      if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > BATCH_MAX_STEPS) throw usage(`batch needs steps: a list of 1 to ${BATCH_MAX_STEPS} steps.`);
      return { tool, steps: args.steps.map((step, i) => parseStep(arm, step, `step ${i}`)) };
    }
    case 'replay': {
      if (args.action === 'list') { if (args.name !== undefined || args.params !== undefined) throw usage('replay list takes no name and no params.'); return { tool, action: 'list' }; }
      if (args.action !== 'run') throw usage('replay needs action: "list" or "run".');
      if (!nonEmpty(args.name)) throw usage('replay run needs name (see replay list).');
      if (args.params !== undefined && !(isObject(args.params) && Object.values(args.params).every(v => typeof v === 'string'))) throw usage('replay run: params is an object with a string for each input of the script (see replay list).');
      return { tool, action: 'run', name: args.name as string, params: (args.params ?? {}) as Record<string, string> };
    }
    case 'snapshot':
      if (args.since !== undefined && args.since !== 'last') throw usage('since must be "last".');
      return { tool, ...(args.since ? { since: 'last' } : {}) };
    case 'read':
      if (args.limit !== undefined && !isInt(args.limit, 1)) throw usage('limit must be a whole number from 1.');
      if (args.offset !== undefined && !isInt(args.offset, 0)) throw usage('offset must be a whole number from 0.');
      if (args.ifNoneMatch !== undefined && args.ifNoneMatch !== 'last') throw usage('ifNoneMatch must be "last".');
      return { tool, ...(args.limit !== undefined ? { limit: args.limit as number } : {}), ...(args.offset !== undefined ? { offset: args.offset as number } : {}), ...(args.ifNoneMatch ? { ifNoneMatch: 'last' } : {}) };
    case 'wait': {
      const given = ['ms', 'text'].filter(key => args[key] !== undefined);
      if (given.length !== 1) throw usage('wait takes ms or text (with an optional timeout), one of them.');
      if (args.ms !== undefined) {
        if (args.timeout !== undefined) throw usage('timeout goes with text, not ms.');
        if (!isInt(args.ms, 0, 30_000)) throw usage('ms must be 0 to 30000.');
        return { tool, spec: { kind: 'time', value: args.ms as number } };
      }
      if (!nonEmpty(args.text)) throw usage('text must be a non-empty string.');
      if (args.timeout !== undefined && !isInt(args.timeout, 0, 30_000)) throw usage('timeout must be 0 to 30000.');
      return { tool, spec: { kind: 'text', value: args.text as string, ...(args.timeout !== undefined ? { timeout: args.timeout as number } : {}) } };
    }
    case 'done':
      if (args.status !== 'completed' && args.status !== 'gave_up') throw usage('done needs status "completed" or "gave_up".');
      if (args.answer !== undefined && typeof args.answer !== 'string') throw usage('answer must be a string.');
      return { tool, status: args.status, answer: typeof args.answer === 'string' ? args.answer : null };
    default: throw usage(`Unknown tool "${tool}".`);
  }
}

/** Steps that are dispatched to the browser as an action: everything except wait. */
export const isAtomic = (step: Step) => step.kind !== 'wait';
export const atomicCount = (steps: readonly Step[]) => steps.filter(isAtomic).length;

/** The one normaliser: a validated step → the runtime act input (src/mcp/tools act semantics). */
export function toRuntimeAct(step: Step, page: number): Record<string, unknown> {
  const input: Record<string, unknown> = { kind: step.kind, page };
  const byRef = step.target && 'ref' in step.target ? step.target.ref : undefined;
  if (byRef && step.kind === 'fill') input.fields = [{ ref: byRef, value: step.value }];
  else if (byRef) input.ref = byRef;
  else if (step.target) Object.assign(input, step.target);
  if (step.value !== undefined && !(byRef && step.kind === 'fill')) input.value = step.value;
  if (step.key !== undefined) input.key = step.key;
  if (step.expect) input.expect = { ...step.expect };
  return input;
}

/** What the ledger keeps of a step: kind and shape, never typed values. */
export function stepSummary(step: Step): Record<string, unknown> {
  const target = !step.target ? 'none' : 'ref' in step.target ? 'ref' : DIRECT_KEYS.find(key => (step.target as Record<string, unknown>)[key] !== undefined) ?? 'none';
  return {
    kind: step.kind, target,
    ...(step.value !== undefined ? { value_length: step.value.length } : {}),
    ...(step.key !== undefined ? { key: step.key } : {}),
    ...(step.ms !== undefined ? { ms: step.ms } : {}),
    ...(step.url !== undefined ? { url_length: step.url.length } : {}),
    ...(step.expect ? { expect: Object.keys(step.expect).sort() } : {})
  };
}
