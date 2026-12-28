import { currentActor, type Actor } from '../../audit/Actor.js';
import { clampDelay, type PacingContext, type PacingModel } from '../../core/options.js';
import { briskInput } from './inputPlan.js';

/**
 * Every pause Waymark adds on its own is asked of the pacing slot, by kind: before an action, between fields, and
 * between the steps of a batch (#153). So one provider decides them all, and one that answers 0 removes them all.
 */
export type PauseContext = Omit<PacingContext, 'sinceObservedMs' | 'shownLines'> & { pageId: number };
export type BatchPause = 'batch-step' | 'requested-wait';

/** Whether the caller's connection asked for ?pace=fast: no reaction time, and pages are left as soon as they are still. */
export const fastPace = () => currentActor()?.pace === 'fast';

interface PacedState {
  pacing: PacingModel;
  observedAt: ReadonlyMap<number, number>;
  shown: ReadonlyMap<number, number>;
  keyOf(actor: Actor | undefined): string | undefined;
}

/** The provider's answer in whole milliseconds. One that fails adds no pause. */
export async function samplePause(s: PacedState, { pageId, ...rest }: PauseContext): Promise<number> {
  if (fastPace() || briskInput()) return 0;
  const observed = s.observedAt.get(pageId);
  const context: PacingContext = { ...rest, sinceObservedMs: observed === undefined ? 60000 : Date.now() - observed, shownLines: s.shown.get(pageId) ?? 0 };
  try { return Math.round(clampDelay(await s.pacing.delay(context))); } catch { return 0; }
}

const batches = new WeakMap<PacedState, Map<string, number>>();

/** The pauses of one batch. The batch is known by its number within the session, not by an id or a time, so a repeated run asks for the same ones. */
export function batchPauses(s: PacedState): (pageId: number, kind: BatchPause, index: number) => Promise<number> {
  const counts = batches.get(s) ?? new Map<string, number>(), key = s.keyOf(currentActor()) ?? '';
  batches.set(s, counts);
  const block = (counts.get(key) ?? 0) + 1;
  counts.set(key, block);
  return (pageId, kind, index) => samplePause(s, { pageId, kind, commit: false, index, block });
}
