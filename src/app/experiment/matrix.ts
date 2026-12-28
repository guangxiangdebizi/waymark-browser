import { FACTORS, LAUNCH_FEATURES, LAUNCH_FLAGS, randomFrom, type Factor } from '../../core/experiment.js';

/** What to run: a base, and what to change in it, one thing at a time (#199). */
export interface Matrix {
  name: string;
  /** `waymark`: everything as it is used, and layers are taken away. `plain`: a browser as a person starts it, and layers are added. */
  base: 'waymark' | 'plain';
  /** Held for every run, the base included. */
  fixed?: Record<string, string>;
  /** Ids to change one at a time, or `all`. */
  factors: string[] | 'all';
  /** Sets of changes made together. */
  combinations?: Array<Record<string, string>>;
  /** Folders of other releases, for the factor `release`. */
  releases?: Record<string, string>;
  /** Pointer movement of a person, from `waymark experiment record`. */
  recordings?: string;
  /** How many signs the test site's detector needs before it asks for a check, and before it refuses. */
  detector?: Rules;
}

/** `ignore`: signs that what is held fixed gives by itself; they would be there in every run. */
export interface Rules { challengeAt: number; refuseAt: number; ignore?: string[] }
export const USUAL_RULES: Rules = { challengeAt: 1, refuseAt: 2 };

export interface Condition { label: string; factors: Record<string, string>; changed: Record<string, string> }
export interface Skipped { factor: string; value: string; why: string }

/** No window over the desk of whoever works here, and no movement between the steps, which no seed can place in time. */
const QUIET = { window: 'headless', 'input.idle': 'off' };
/** A browser without a window says so by itself, unless a Persona speaks for it. */
const WITHOUT_WINDOW: Rules = { ...USUAL_RULES, ignore: ['headless', 'window-beyond-screen'] };
export const BUILT_IN: Readonly<Record<string, Matrix>> = {
  subtract: { name: 'subtract', base: 'waymark', fixed: QUIET, factors: 'all', detector: WITHOUT_WINDOW },
  add: { name: 'add', base: 'plain', fixed: QUIET, factors: 'all', detector: WITHOUT_WINDOW }
};

const factorOf = (id: string): Factor => {
  const factor = FACTORS.find(item => item.id === id);
  if (!factor) throw new Error(`There is no factor ${id}. Factors: ${FACTORS.map(item => item.id).join(', ')}.`);
  return factor;
};

/** Values that cannot be run here, and why. */
function blocked(factor: Factor, value: string, matrix: Matrix): string | undefined {
  if (factor.id === 'input.model' && value === 'replay' && matrix.recordings) return undefined;
  if (factor.id === 'release') return matrix.releases?.[value] || value === 'this' ? undefined : `matrix.releases names no folder for ${value}`;
  return factor.waiting?.[value];
}

/** Every run's conditions: the base, then each factor by itself, then the combinations. */
export function conditionsOf(matrix: Matrix): { conditions: Condition[]; skipped: Skipped[] } {
  const base = Object.fromEntries(FACTORS.map(factor => [factor.id, matrix.base === 'plain' && factor.plain && !blocked(factor, factor.plain, matrix) ? factor.plain : factor.usual]));
  for (const [id, value] of Object.entries(matrix.fixed ?? {})) base[id] = checkValue(id, value, matrix);
  const conditions: Condition[] = [{ label: 'base', factors: base, changed: {} }], skipped: Skipped[] = [];
  const add = (changed: Record<string, string>, label = Object.entries(changed).map(([id, value]) => `${id}=${value}`).join(' ')) => conditions.push({ label, factors: { ...base, ...changed }, changed });
  for (const id of matrix.factors === 'all' ? FACTORS.map(item => item.id) : matrix.factors) {
    const factor = factorOf(id), values = id === 'release' ? ['this', ...Object.keys(matrix.releases ?? {})] : factor.values;
    if (Object.hasOwn(matrix.fixed ?? {}, id)) continue;
    for (const value of values) {
      if (value === base[id]) continue;
      const why = blocked(factor, value, matrix) ?? idle(id, value, base);
      if (why) skipped.push({ factor: id, value, why });
      else if (id.startsWith('persona.') && base.persona === 'off') add({ persona: 'on', ...others(id), [id]: value }, `${id}=${value}`);
      else add({ [id]: value });
    }
  }
  for (const changed of matrix.combinations ?? []) { for (const [id, value] of Object.entries(changed)) checkValue(id, value, matrix); add(changed); }
  return { conditions, skipped };
}

/** One part of a Persona by itself: the Persona is there, and its other parts are left out. */
const others = (id: string): Record<string, string> => Object.fromEntries(FACTORS.filter(item => item.id.startsWith('persona.') && item.id !== id).map(item => [item.id, 'off']));
/** A switch that does nothing here would only look like a layer without effect. */
function idle(id: string, value: string, base: Record<string, string>): string | undefined {
  if (id === 'launch.scale-factor' && base.persona === 'off') return 'without a Persona this option is not given';
  if (id === 'persona' && value === 'on') return 'its parts are switched on one by one';
  return undefined;
}

function checkValue(id: string, value: string, matrix: Matrix): string {
  const factor = factorOf(id), why = blocked(factor, value, matrix);
  if (id !== 'release' && !factor.values.includes(value)) throw new Error(`${id} has the values ${factor.values.join(', ')}, not ${value}.`);
  if (why) throw new Error(`${id}=${value} cannot be run: ${why}.`);
  return value;
}

export interface Run { condition: Condition; repeat: number; seed: number; order: number }
/**
 * The runs in the order they are made: every round has each condition once, shuffled, so that what changes with time hits
 * all of them alike. The runs of a round share a seed.
 */
export function schedule(conditions: Condition[], repeat: number, seed: number): Run[] {
  const draw = randomFrom(seed), runs: Run[] = [];
  for (let round = 0; round < repeat; round++) {
    const roundSeed = Math.floor(draw() * 2 ** 31), order = [...conditions];
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(draw() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    for (const condition of order) runs.push({ condition, repeat: round, seed: roundSeed, order: runs.length });
  }
  return runs;
}

/** The settings a run needs besides the switches. */
export function settingsOf(factors: Record<string, string>): Record<string, any> {
  let settings: Record<string, any> = {};
  for (const factor of FACTORS) settings = merge(settings, factor.settings?.[factors[factor.id]] ?? {});
  return settings;
}
function merge(a: Record<string, any>, b: object): Record<string, any> {
  const all = { ...a };
  for (const [key, value] of Object.entries(b)) all[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge(all[key] ?? {}, value) : value;
  return all;
}
export const launchFactors = new Set([...Object.keys(LAUNCH_FLAGS), ...Object.keys(LAUNCH_FEATURES)]);
