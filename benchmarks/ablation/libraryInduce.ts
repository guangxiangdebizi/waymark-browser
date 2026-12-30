import { INPUT_NAME, type ScriptStep } from './library.js';

/**
 * One script from several verified attempts at instances of the same task (issue #147). Question: which parts of the
 * steps are the task's own words, and which are fixed? Rule: a field that is the same in every source stays; one that
 * differs is kept only when it is the same text around the instance's public input values, which then become inputs.
 * Everything else is a reason to learn nothing: another number of steps, another kind of step, a difference the inputs
 * do not explain (an id read from a page), a selector that differs, an input that no two sources tell apart, an input
 * no step uses (the script would do the same whatever it is). Nothing is averaged, dropped or guessed.
 */

export const MIN_SOURCES = 3;

export interface InducedFrom { intent: string; inputs: Readonly<Record<string, string>>; steps: readonly ScriptStep[] }
export type Induction = { steps: ScriptStep[]; inputs: string[]; description: string } | { reason: string };

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

class Refusal extends Error {}

/** The text with every input value of this source replaced by its {{name}}, longest values first, in one pass. */
function templateOf(text: string, inputs: Readonly<Record<string, string>>): string {
  const names = new Map(Object.entries(inputs).map(([name, value]) => [value, name]));
  const values = [...names.keys()].sort((a, b) => b.length - a.length);
  return text.replace(new RegExp(values.map(escape).join('|'), 'g'), value => `{{${names.get(value)}}}`);
}

/** The one form of these texts, or undefined when their differences are not the inputs. */
function common(texts: readonly string[], sources: readonly InducedFrom[]): string | undefined {
  if (texts.every(t => t === texts[0])) return texts[0];
  const forms = texts.map((t, i) => templateOf(t, sources[i].inputs));
  return forms.every(f => f === forms[0]) ? forms[0] : undefined;
}

function merge(values: readonly unknown[], sources: readonly InducedFrom[], where: string, field: string): unknown {
  const [first] = values;
  if (values.every(v => typeof v === 'string')) {
    const form = common(values as string[], sources);
    if (form === undefined) throw new Refusal(`${where}: ${field} differs between the sources in a way their inputs do not explain`);
    if (field === 'selector' && form !== first) throw new Refusal(`${where}: a selector that differs between instances is not learned`);
    return form;
  }
  if (values.every(v => v && typeof v === 'object' && !Array.isArray(v))) {
    const keys = Object.keys(first as object).sort();
    if (values.some(v => Object.keys(v as object).sort().join() !== keys.join())) throw new Refusal(`${where}: the sources give different fields`);
    return Object.fromEntries(Object.keys(first as object).map(k => [k, merge(values.map(v => (v as Record<string, unknown>)[k]), sources, where, k)]));
  }
  if (values.some(v => JSON.stringify(v) !== JSON.stringify(first))) throw new Refusal(`${where}: ${field} differs between the sources`);
  return first;
}

export function induce(sources: readonly InducedFrom[]): Induction {
  try {
    if (sources.length < MIN_SOURCES) throw new Refusal(`${sources.length} verified source(s), ${MIN_SOURCES} are needed`);
    const names = Object.keys(sources[0].inputs).sort();
    if (!names.length || sources.some(s => Object.keys(s.inputs).sort().join() !== names.join())) throw new Refusal('the instances do not have the same inputs');
    for (const name of names) {
      if (!INPUT_NAME.test(name)) throw new Refusal(`input name ${JSON.stringify(name)}`);
      const values = sources.map(s => s.inputs[name]);
      if (values.some(v => !v.trim())) throw new Refusal(`input ${name} is empty in a source`);
      if (new Set(values).size !== values.length) throw new Refusal(`input ${name} has the same value in two sources: what depends on it cannot be told from a constant`);
    }
    for (const s of sources) {
      const values = Object.entries(s.inputs), inside = values.find(([a, x]) => values.some(([b, y]) => a !== b && y.includes(x)));
      if (inside) throw new Refusal(`input ${inside[0]} is part of another input's value in a source: which one a step uses cannot be told`);
    }
    const lengths = new Set(sources.map(s => s.steps.length));
    if (lengths.size > 1) throw new Refusal(`the sources do not take the same steps (${sources.map(s => s.steps.length).join(', ')} of them)`);
    const steps = sources[0].steps.map((_, i) => merge(sources.map(s => s.steps[i]), sources, `step ${i}`, 'step') as ScriptStep);
    const text = JSON.stringify(steps), idle = names.filter(name => !text.includes(`{{${name}}}`));
    if (idle.length) throw new Refusal(`no step uses the input(s) ${idle.join(', ')}: the script would do the same whatever they are`);
    const description = common(sources.map(s => s.intent), sources);
    if (description === undefined) throw new Refusal('the task texts differ in more than their inputs');
    return { steps, inputs: names, description };
  } catch (err) {
    if (err instanceof Refusal) return { reason: err.message };
    throw err;
  }
}
