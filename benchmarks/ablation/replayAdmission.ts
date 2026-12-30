import { armById } from './arms.js';
import type { LibraryRecord } from './library.js';

/**
 * May a cell of a replay arm count in a formal figure (issue #147)? Only when what its library offered is known to
 * transfer, and nothing of it was learned from the cell's own task or, for a benchmark, from the benchmark itself (a
 * test set is not learned from; the fixture site is the study's own and has instances for learning). A library without
 * a usable script offers nothing, so its arm is an honest L2 with a look into an empty library. The other arms of the
 * run are not touched by this: the answer is per cell, never per run.
 */
const OWN_SITES = ['fixture'];

export function replayGap(invariant: Record<string, unknown> | null | undefined, cell: { benchmark: string; task_id: string; arm: string }): string | null {
  if (!armById(cell.arm).replay) return null;
  const library = invariant?.library as Partial<LibraryRecord> | null | undefined;
  if (!library?.validity || !Array.isArray(library.learned_on)) return 'the run record does not say what the replay library was learned on';
  if (library.validity === 'connectivity-only') return 'the replay library holds a script that was never shown to transfer to held-out values (connectivity only)';
  if (library.learned_on.includes(`${cell.benchmark}/${cell.task_id}`)) return 'the replay library was learned or tried on this very task';
  if (!OWN_SITES.includes(cell.benchmark) && library.learned_on.some(task => task.startsWith(`${cell.benchmark}/`))) return `the replay library was learned on tasks of ${cell.benchmark}, the benchmark it is measured on`;
  return null;
}
