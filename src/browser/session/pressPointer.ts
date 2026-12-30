import type { Frame, Page } from 'playwright-core';
import { redactUrl } from '../../audit/AuditLog.js';
import { pageInput } from '../input/device.js';
import { longPress, tap } from '../input/TouchExecutor.js';
import { WaymarkError } from '../../errors.js';
import { callSignal } from '../../core/callSignal.js';
import type { PointerActor, PointerInput } from '../../core/options.js';
import { holdPageMenu } from '../../core/pageMenu.js';
import { clickPointer, movePointer } from '../InputActor.js';
import { sendClick } from './dispatchLog.js';
import { briskInput } from './inputPlan.js';

/** A page nobody watches gets no trajectory; a provider the owner chose for the slot is asked all the same. */
const direct = (actor: PointerActor) => briskInput() && actor.manifest.id === 'action.pointer.bezier';

/** So often the pointer goes after a target that moves. A person gives up then as well. */
const TURNS = 4;

/**
 * Moves through the provider, and on to where the target is by then: the pointer takes its time, and a page can lay itself
 * out anew meanwhile (a late picture, a bar that opens). Returns the input for the point it has come to.
 */
async function arrive(actor: PointerActor, given: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<PointerInput> {
  const left = given.follow && purpose !== 'ambient' ? watchLeaving(given.page) : undefined;
  try {
    for (let input = given, turn = 1; ; turn++) {
      await actor.move(input, purpose);
      const now = input.signal?.aborted ? undefined : await input.follow?.().catch((error: unknown) => {
        // What shows over the target now that the pointer is on it is what a hover is for, and so is the page it opens (#474).
        if (purpose === 'hover' && (left?.to !== undefined || error instanceof WaymarkError && error.data.reason === 'occluded')) return undefined;
        if (left?.to === undefined) throw error;
        throw new WaymarkError('TARGET_DRIFT', `The page went on to ${redactUrl(left.to)} as the pointer came to the target, so the target was not clicked. Look at the page before you go on.`, { reason: 'navigated', navigatedTo: redactUrl(left.to), outcome: 'observed', dispatched: 'part' });
      });
      if (!now || Math.abs(now.x - input.x) < 1 && Math.abs(now.y - input.y) < 1) return input;
      if (turn === TURNS) throw new WaymarkError('TARGET_DRIFT', 'The target keeps moving, and the pointer did not reach it. It was not clicked. Wait a moment and try again.', { reason: 'moving' });
      input = { ...input, ...now };
    }
  } finally { left?.stop(); }
}

/** Where the page itself has gone since, if it went. */
function watchLeaving(page: Page): { to?: string; stop(): void } {
  const note = (frame: Frame) => { if (!frame.parentFrame()) watch.to = frame.url(); };
  const watch: { to?: string; stop(): void } = { stop: () => { page.off('framenavigated', note); } };
  page.on('framenavigated', note);
  return watch;
}

/** Moves the pointer through the provider, or puts it there at once where nobody watches the way. */
export async function glidePointer(actor: PointerActor, input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void> {
  if (pageInput(input.page) === 'touch') throw new WaymarkError('USAGE', 'No hover on touch. Tap the control instead.');
  if (!direct(actor) || purpose === 'ambient') { await arrive(actor, input, purpose); return; }
  await movePointer(input.page, input.x, input.y);
  actor.place?.(input.page, { x: input.x, y: input.y });
}

/** Sends one click through the pointer provider. `shellTab` is the tab's id in the desktop window, when it has one. */
export async function pressPointer(actor: PointerActor, input: PointerInput, shellTab: number | undefined): Promise<void> {
  const release = input.button === 'right' ? holdPageMenu(shellTab) : undefined;
  try {
    await sendClick(input.page, async () => {
      if (pageInput(input.page) === 'touch') {
        const point = {x:input.x, y:input.y};
        if (input.button === 'right') return longPress(input.page, point);
        if (input.button && input.button !== 'left') throw new WaymarkError('USAGE','No middle button on touch. Use a tap.');
        return tap(input.page, point);
      }
      if (input.instant || direct(actor)) { await clickPointer(input.page, input.x, input.y, 0, input.button); actor.place?.(input.page, { x: input.x, y: input.y }); }
      else {
        const asked = { ...input, signal: input.signal ?? callSignal() };
        await (actor.press && input.follow ? actor.press(await arrive(actor, asked, 'click')) : actor.invoke(asked));
      }
    });
  } finally { release?.(); }
}
