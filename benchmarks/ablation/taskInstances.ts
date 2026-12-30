import { FIXTURE_FAMILIES } from './adapters/fixtureInstances.js';
import { sha256 } from './canonical.js';
import { loadPinnedManifest } from './webarena/pin.js';
import { parseRawManifest } from './webarena/rawManifest.js';

/**
 * Which tasks are instances of one another, from the benchmark's own public definitions. Question: what may a replay
 * script learned on some instances be given on another one? Only the values a task text states (never an expected
 * state): WebArena's intent_template with its instantiation_dict, the fixture's families. A WebArena family is the
 * template's text, not its number (241 texts share 190 numbers). The replay library learns per family and is tried on
 * an instance with other values; the executor is never told a family or its inputs.
 */

export interface TaskInstance { family: string; inputs: Readonly<Record<string, string>> }

let webarena: Map<string, TaskInstance> | undefined;
const inputName = (key: string) => key.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

function webarenaInstances(): Map<string, TaskInstance> {
  return webarena ??= new Map(parseRawManifest(loadPinnedManifest()).flatMap(t => {
    const values = Object.entries(t.instantiation_dict);
    return values.length && values.every(([, v]) => typeof v === 'string') ? [[String(t.task_id), { family: `webarena-${t.intent_template_id}-${sha256(t.intent_template).slice(0, 8)}`, inputs: Object.fromEntries(values.map(([k, v]) => [inputName(k), v as string])) }] as const] : [];
  }));
}

const fixture = new Map<string, TaskInstance>(FIXTURE_FAMILIES.flatMap(f => f.instances.map((inputs, i) => [`${f.family}-${i + 1}`, { family: f.family, inputs }] as const)));

/** The family and inputs of a task; null when the benchmark states none (then only its own script can be captured). */
export function instanceOf(benchmark: string, taskId: string): TaskInstance | null {
  return (benchmark === 'fixture' ? fixture : benchmark === 'webarena' ? webarenaInstances() : new Map<string, TaskInstance>()).get(taskId) ?? null;
}
