import type { Recipe } from '../../core/plaza/recipe.js';
import type { RunRecord } from './journal.js';

/**
 * In which order a scheduled reading takes the items of its lists (#333). A reading belongs to its day, so every run
 * begins anew. Where the time is not enough for all of them, the next run begins with what no run has read, and goes on
 * with what was read longest ago: with ten accounts and time for six, each of them is read at least every other day.
 */

/** The name of a forEach in the journal: its phase, and its place in it (steps.ts runSteps). */
export const listKey = (phase: string, path: string): string => `${phase}/${path}`;

/**
 * What a run leaves to the next one, by list: its items in the order of their last turn, the longest ago first. Those that
 * have had none are not there. What the run did not come to keeps the place it had.
 */
export function turnsAfter(run: RunRecord | undefined): Record<string, string[]> | undefined {
  if (!run || run.status === 'succeeded') return undefined;
  const { before = {}, progress, taking = {} } = run, outOfTime = run.status !== 'failed' || run.error?.reason === 'PHASE_BUDGET';
  return Object.fromEntries([...new Set([before, progress, taking].flatMap(Object.keys))].map(list => {
    const read = progress[list] ?? [], at = taking[list];
    // An item that was cut off is still to be read, so it goes first. But not one the run failed at, nor one that had all
    // the time there was: the others would wait behind it for good.
    const had = new Set(at && !(outOfTime && read.length) ? [...read, at] : read);
    return [list, [...(before[list] ?? []).filter(id => !had.has(id)), ...had]];
  }));
}

/** The items in their turn; `before` is what turnsAfter left. */
export function inTurn<T extends { id: string }>(items: T[], before: string[] = []): T[] {
  const turns = new Map(before.map((id, turn) => [id, turn]));
  return [...items].sort((a, b) => (turns.get(a.id) ?? -1) - (turns.get(b.id) ?? -1));
}

/** How many items of its lists a run has not read. Lists inside a list, or behind a condition, are not counted. */
export function leftOf(recipe: Recipe, { inputs, progress }: Pick<RunRecord, 'inputs' | 'progress'>): number {
  return recipe.phases.flatMap(({ name, steps }) => steps.map((step, index) => {
    const items = step.kind === 'forEach' ? inputs[step.in.slice('inputs.'.length)] : undefined;
    return Array.isArray(items) ? Math.max(0, items.length - (progress[listKey(name, `s${index}`)]?.length ?? 0)) : 0;
  })).reduce((sum, left) => sum + left, 0);
}
