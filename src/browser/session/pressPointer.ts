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

/** Moves the pointer through the provider, or puts it there at once where nobody watches the way. */
export async function glidePointer(actor: PointerActor, input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void> {
  if (pageInput(input.page) === 'touch') throw new WaymarkError('USAGE', 'No hover on touch. Tap the control instead.');
  if (!direct(actor) || purpose === 'ambient') return await actor.move(input, purpose);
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
      else await actor.invoke({ ...input, signal: input.signal ?? callSignal() });
    });
  } finally { release?.(); }
}
