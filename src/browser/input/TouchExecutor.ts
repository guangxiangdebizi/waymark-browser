import type { Locator, Page } from 'playwright-core';
import type { ContactPlan, InputPlan, Point } from '../../core/inputPlan.js';
import { abortableSleep, throwIfUserAborted } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import { assertInput, pageInput } from '../../core/pageInput.js';
import { WaymarkError } from '../../errors.js';
import { planHold, planSwipes, planTap } from '../../capabilities/providers/touchPlan.js';
import { answered } from '../../capabilities/execution/answered.js';
import { heightAboveKeyboard, touching } from './phoneKeyboard.js';

/** Delivers one contact of a finger as it was planned (#181, #202). A page that takes a mouse refuses it. */
export async function executeContact(page: Page, plan: ContactPlan, signal = callSignal()): Promise<void> {
  if ((plan as InputPlan).kind !== 'contact') throw new WaymarkError('UNSUPPORTED', `A ${(plan as InputPlan).kind} plan is not for a finger.`);
  assertInput(page, 'touch');
  // A tap, not a swipe: only that opens the keyboard of a field.
  if (plan.points.length === 1) touching(page);
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel', touchPoints: Point[] = []) => answered(page, cdp.send('Input.dispatchTouchEvent', { type, touchPoints }));
  let down = false;
  try {
    for (const { x, y, dt } of plan.points) {
      throwIfUserAborted(signal);
      await send(down ? 'touchMove' : 'touchStart', [{ x, y }]);
      down = true;
      if (dt) await abortableSleep(dt, signal);
    }
    throwIfUserAborted(signal);
    await send(plan.end === 'cancel' ? 'touchCancel' : 'touchEnd');
    down = false;
  } finally {
    if (down) await send('touchCancel').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
}

export const tap = (page: Page, at: Point, signal?: AbortSignal): Promise<void> => executeContact(page, planTap(at), signal);

/**
 * A click on a control that Playwright finds and waits for, with what the page is operated with: Playwright itself always
 * clicks with a mouse.
 */
export async function clickControl(locator: Locator, options: { timeout?: number } = {}): Promise<void> {
  const page = locator.page();
  if (pageInput(page) !== 'touch') return await locator.click(options);
  // Not a trial click: that one moves the mouse in the page.
  await locator.scrollIntoViewIfNeeded(options);
  const box = await locator.boundingBox(options);
  if (!box) throw new WaymarkError('TARGET_NOT_FOUND', 'The control went away before it was tapped. Take a new snapshot.');
  await tap(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
}

/** Chromium desktop can deliver an ordinary click on touchEnd after a long hold.
 * Cancel that contact. If no native menu arrived, notify the page, not the OS. */
export async function longPress(page: Page, point: Point): Promise<void> {
  const monitor = await page.evaluateHandle(({ x, y }) => {
    const target = document.elementFromPoint(x, y);
    const flag = { seen: false };
    const onMenu = { handleEvent() { flag.seen = true; } };
    window.addEventListener('contextmenu', onMenu, true);
    return { target, flag, stop() { window.removeEventListener('contextmenu', onMenu, true); } };
  }, point);
  try {
    await executeContact(page, planHold(point));
    const ok = await monitor.evaluate(({ target, flag }, { x, y }) => {
      if (flag.seen) return true;
      if (!target || document.elementFromPoint(x, y) !== target) return false;
      target.dispatchEvent(new PointerEvent('contextmenu', { pointerType: 'touch', button: 2, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true }));
      return true;
    }, point);
    if (!ok) throw new WaymarkError('TARGET_NOT_FOUND', 'Target changed during hold. Check the page before retrying.');
  } finally {
    await monitor.evaluate(m => m.stop()).catch(() => undefined);
    await monitor.dispose().catch(() => undefined);
  }
}

export async function swipe(page: Page, dx: number, dy: number, at?: Point, signal = callSignal()): Promise<void> {
  const view = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  view.height = heightAboveKeyboard(page, view.height);
  for (const plan of planSwipes(dx, dy, view, at)) await executeContact(page, plan, signal);
}
