import type { Page } from 'playwright-core';
import { limitMs } from '../../core/deadline.js';
import { layer } from '../../core/experiment.js';

/**
 * Focus emulation makes a page behave as the focused one whatever window or tab is in front, so its input needs no
 * bringToFront and no turn at the window focus (#182). Whether a page can do it is found out by asking it, never by the
 * name of its browser.
 *
 * The session that asked for it is kept for as long as the page lives. Chromium has one switch per page, not one per
 * session: when any session that turned it on detaches, it is off for the page, also if others (Playwright's own among
 * them) turned it on too, and the page sees a `blur`. A session that never touched the switch may come and go.
 */
interface Hold { on: Promise<boolean>; failedAt?: number }
const holds = new WeakMap<Page, Hold>();

/** A page that is busy or shows a dialog answers late. The act then goes the shared way; the request stays out and counts for later ones. */
const ANSWER_MS = 2000;
/** Browsers without it refuse at once and for good, but a refusal can also be a page that was just going away. */
const RETRY_MS = 30_000;

/** Whether the page has focus emulation, turned on at the first call. False: its input needs the real window focus. */
export async function emulatesFocus(page: Page, answerMs = ANSWER_MS): Promise<boolean> {
  if (!layer('focus.emulation')) return false;
  let hold = holds.get(page);
  if (!hold || hold.failedAt !== undefined && Date.now() - hold.failedAt >= RETRY_MS) holds.set(page, hold = turnOn(page));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), limitMs(answerMs)); });
  try { return await Promise.race([hold.on, late]); }
  finally { clearTimeout(timer); }
}

function turnOn(page: Page): Hold {
  // A page object outlives a lost session only when its connection does; the next act then turns it on again.
  const lost = () => { if (holds.get(page) === hold) holds.delete(page); };
  const hold: Hold = { on: request(page, lost).then(on => { if (!on) hold.failedAt = Date.now(); return on; }) };
  return hold;
}

async function request(page: Page, lost: () => void): Promise<boolean> {
  try {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('Emulation.setFocusEmulationEnabled', { enabled: true });
      session.on('close', lost);
      return true;
    } catch {
      await session.detach().catch(() => undefined);
      return false;
    }
  } catch { return false; } // not Chromium, or the page is gone
}
