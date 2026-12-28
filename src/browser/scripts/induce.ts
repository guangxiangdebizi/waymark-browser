import type { AuditEvent } from '../../audit/AuditLog.js';
import { usage } from '../../errors.js';
import type { BatchStep } from '../Batch.js';
import type { ExpectSpec } from '../Expect.js';
import { lineUp, type Column } from './align.js';
import { stepWords, type ScriptInput } from './script.js';
import { slug, textTemplate, urlCheck, urlTemplate, writeUrl, type Part, type Varying } from './template.js';
import { works, type LedgerPort, type StepTarget, type TracedRun, type TracedStep } from './trace.js';

export const INDUCTION_VERSION = 1;
const URL_WAIT_MS = 10_000;

export interface Induced {
  steps: BatchStep[];
  inputs: ScriptInput[];
  end?: ExpectSpec;
  /** What single runs did besides. */
  dropped: string[];
}

const KIND_OF: Record<string, ScriptInput['kind']> = {
  password: 'secret', number: 'number', range: 'number', date: 'date', month: 'date', week: 'date', time: 'date', 'datetime-local': 'date',
  select: 'choice', combobox: 'choice', listbox: 'choice', checkbox: 'boolean', radio: 'boolean', switch: 'boolean'
};

/** The inputs found so far. What varies in the same way in two places is one input: the order in the address and in a link. */
class InputList {
  readonly inputs: ScriptInput[] = [];
  private readonly known = new Map<string, string>();

  add(hint: string, input: Omit<ScriptInput, 'name'>, values?: ReadonlyArray<string | undefined>): string {
    const id = values?.every(value => value !== undefined && value !== '***') ? JSON.stringify(values) : undefined;
    const known = id && this.known.get(id);
    if (known) return known;
    const base = slug(hint) || 'value';
    let name = base;
    for (let n = 2; this.inputs.some(item => item.name === name); n++) name = `${base}_${n}`;
    this.inputs.push({ name, ...input });
    if (id) this.known.set(id, name);
    return name;
  }

  find(part: Varying): string | undefined { return this.known.get(JSON.stringify(part.values)); }

  part(part: Varying, label: string): string {
    return this.add(part.hint, { kind: part.values.includes('***') ? 'secret' : 'text', required: true, label }, part.values);
  }
}

const label = (target: StepTarget) => target.name ?? target.text ?? '';
const written = (parts: Part[], inputs: InputList, where: string) => parts.map(part => typeof part === 'string' ? part : `{{${inputs.part(part, where)}}}`).join('');

/** The step to copy: one that a snapshot named, because its role and full name are known. */
const model = (column: Column): TracedStep => column.steps.findLast(step => step?.control) ?? column.steps.findLast(Boolean)!;

function targetFields(column: Column, inputs: InputList): Partial<BatchStep> {
  const step = model(column), target = step.target;
  if (!target) return {};
  if (target.selector) return { selector: target.selector, ...(target.frame ? { frame: target.frame } : {}), ...(target.nth !== undefined ? { nth: target.nth } : {}) };
  const names = column.steps.flatMap(item => item?.target ? [label(item.target)] : []);
  const role = target.role ?? '', where = `${role} name`.trim();
  const same = names.every(name => name.toLowerCase() === names[0].toLowerCase());
  const name = same ? label(target) : written(textTemplate(names, role) ?? [{ values: names, hint: role || 'item' }], inputs, where);
  const place = { ...(target.frame ? { frame: target.frame } : {}), ...(target.nth !== undefined ? { nth: target.nth } : {}) };
  if (!role) return { text: name, ...place };
  // Exact: "Amount" must not settle for "Amount in cents" on a page that has changed.
  return { find: { role, ...(name ? { name } : {}), ...(step.control ? { exact: true } : target.exact !== undefined ? { exact: target.exact } : {}), ...place } };
}

function valueField(column: Column, inputs: InputList): Partial<BatchStep> {
  const step = model(column);
  if (!step.takesValue) return {};
  const shown = column.steps.map(item => item?.constant), kind = KIND_OF[step.control ?? ''] ?? (step.kind === 'select' ? 'choice' : 'text');
  if (column.everywhere && shown[0] !== undefined && shown.every(value => value === shown[0])) return { value: shown[0] };
  const name = label(step.target ?? {});
  return { value: `{{${inputs.add(name || step.target?.selector || step.kind, { kind, required: column.everywhere, ...(name ? { label: name } : {}) }, shown)}}}` };
}

/** Where the step led, when it led there in every run. */
function arrival(column: Column, inputs: InputList): Partial<BatchStep> {
  const steps = column.steps.filter(step => step !== undefined);
  if (!column.everywhere || !steps.every(step => step.after && (step.kind === 'navigate' || step.after !== step.before))) return {};
  const form = urlTemplate(steps.map(step => step.after!));
  return form ? { expect: { url: urlCheck(form, part => inputs.find(part)), timeoutMs: URL_WAIT_MS } } : {};
}

function stepOf(column: Column, inputs: InputList): BatchStep {
  const step = model(column);
  if (step.kind === 'navigate') {
    const url = writeUrl(urlTemplate(column.steps.map(item => item!.url!))!, part => inputs.part(part, 'address'));
    return { kind: 'navigate', url, ...arrival(column, inputs) };
  }
  return { kind: step.kind, ...targetFields(column, inputs), ...step.rest, ...valueField(column, inputs), ...arrival(column, inputs) };
}

/** A fresh page has to be opened first; where the runs did not say how, it is the address they began at. */
function opening(columns: Column[], runs: readonly TracedRun[], inputs: InputList): BatchStep[] {
  const first = columns[0], starts = runs.map(run => run.startUrl);
  if (!first || model(first).kind === 'navigate' || !starts.every(url => url !== undefined)) return [];
  const form = urlTemplate(starts);
  return form && !form.loose ? [{ kind: 'navigate', url: writeUrl(form, part => inputs.part(part, 'address')) }] : [];
}

/** Headings and named controls of a stored snapshot, in reading order; headings say most about where one has got to. */
function wordsOf(text: string): string[] {
  const lines = text.split('\n'), headings = lines.flatMap(line => /^h[1-3]: (.+)$/.exec(line)?.[1] ?? []);
  const named = lines.flatMap(line => { const hit = /^\[ref=\w+\] \S+ ("(?:[^"\\]|\\.)*")/.exec(line); try { return hit ? [JSON.parse(hit[1]) as string] : []; } catch { return []; } });
  return [...headings, ...named].map(item => item.trim()).filter(item => item.length > 1 && item.length <= 120);
}

interface Ending { url?: string; earlierUrl?: string; words?: string[]; earlierWords: string[]; waited: Array<{ for: string; value: string }> }

/** What one run saw before its last working step, and between that and whatever it did next. */
function endingOf(run: TracedRun, last: TracedStep, ledger: LedgerPort): Ending {
  const next = run.steps.find(step => step.at > last.at && (works(step) || step.kind === 'navigate'))?.at ?? run.events.length;
  const words = (events: AuditEvent[]) => {
    const id = events.findLast(event => event.action === 'snapshot')?.basisSnapshotId, stored = id ? ledger.storedSnapshot(id) : undefined;
    return stored && wordsOf(stored.text);
  };
  const after = run.events.slice(last.at + 1, next);
  return {
    url: after.findLast(event => event.after?.url)?.after?.url ?? last.after, earlierUrl: last.before,
    words: words(after), earlierWords: words(run.events.slice(0, last.at)) ?? [],
    waited: after.filter(event => event.action === 'wait').map(event => event.target as { for: string; value: string })
  };
}

const WAITED: Record<string, 'text' | 'noText' | 'selector'> = { text: 'text', noText: 'noText', selector: 'selector' };

/**
 * What was true at the end of every run and not before its last working step. An address or a heading that was there
 * all along proves nothing, so then there is no end state and the caller has to say what success looks like.
 */
export function endState(columns: Column[], runs: readonly TracedRun[], inputs: InputList, ledger: LedgerPort): ExpectSpec | undefined {
  const last = columns.findLast(column => column.everywhere && works(model(column))) ?? columns.findLast(column => column.everywhere);
  if (!last) return undefined;
  const ends = runs.map((run, i) => endingOf(run, last.steps[i]!, ledger)), first = ends[0];
  const end: ExpectSpec = {};
  const waited = first.waited.findLast(item => WAITED[item.for] && ends.every(other => other.waited.some(seen => seen.for === item.for && seen.value === item.value)));
  if (waited) end[WAITED[waited.for]] = waited.value;
  if (!end.text) end.text = first.words?.find(word => ends.every(other => other.words?.includes(word) && !other.earlierWords.includes(word)));
  if (!end.text) delete end.text;
  const moved = ends.every(other => other.url && other.url !== other.earlierUrl), form = ends.every(other => other.url) ? urlTemplate(ends.map(other => other.url!)) : undefined;
  if (!moved && !Object.keys(end).length) return undefined;
  if (form) end.url = urlCheck(form, part => inputs.find(part));
  return { ...end, timeoutMs: URL_WAIT_MS };
}

function droppedWords(runs: readonly TracedRun[], dropped: Array<{ run: number; step: TracedStep }>): string[] {
  return dropped.filter(({ step }) => works(step) || step.kind === 'navigate' || step.unusable).map(({ run, step }) => {
    const words = stepWords({ kind: step.kind, ...step.target, ...(step.url ? { url: step.url } : {}), ...(step.rest.key ? { key: step.rest.key } : {}) } as BatchStep);
    return `${runs[run].session}: ${words} (${step.unusable ?? 'not in every run'})`;
  });
}

/** One script from several runs of the same task: what they share, with inputs where they differ. */
export function induce(runs: readonly TracedRun[], ledger: LedgerPort): Induced {
  const line = lineUp(runs), inputs = new InputList();
  if (!line.columns.some(column => column.everywhere)) {
    throw usage(`These ${runs.length} runs have no step in common. Name sessions that did the same task, or save the steps by hand.`);
  }
  const steps = [...opening(line.columns, runs, inputs), ...line.columns.map(column => stepOf(column, inputs))];
  return { steps, inputs: inputs.inputs, end: endState(line.columns, runs, inputs, ledger), dropped: droppedWords(runs, line.dropped) };
}
