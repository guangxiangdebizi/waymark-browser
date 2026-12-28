import type { Frame, Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { focusedFrame } from '../perception/isolatedTarget.js';
import { framePool } from '../protocol/framePool.js';
import { bounded } from '../runtimeHelpers.js';

/**
 * How long the page may take for its turn: as long as a person needs to bring the hand from the mouse to the keys (0.4 s
 * in the keystroke-level model of Card, Moran and Newell). A page that is busy for longer gets the keys all the same.
 */
const TURN_MS = 400;

/**
 * A timer, a frame and a timer. What an event handler has put into a timer, into a frame, or into one from within the
 * other, is done by then. A hidden page draws no frames, for itself neither.
 */
const TURN = `new Promise(done => {
  const last = () => setTimeout(done);
  setTimeout(() => { if (document.visibilityState === 'hidden') last(); else requestAnimationFrame(last); });
})`;

/**
 * Waits until the page has run what the last input put into its queue (#244), in the document that has the focus: a frame
 * can run in a process of its own. The focus itself may still be on its way there, or move once more in that time, so
 * the document that has it afterwards gets a turn as well.
 */
export async function pageTurn(page: Page, ms = TURN_MS): Promise<void> {
  const turns = async () => {
    for (let done: Frame | undefined;;) {
      const frame = await focusedFrame(page).catch(() => page.mainFrame());
      if (frame === done) return;
      if (!await framePool.evaluate(page, frame, TURN, { awaited: true })) await frame.evaluate(TURN);
      done = frame;
    }
  };
  await bounded(turns(), limitMs(ms)).catch(() => undefined);
}
