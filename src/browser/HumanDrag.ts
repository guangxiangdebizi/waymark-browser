import { planDrag, planNudge } from '../capabilities/providers/pointerPlan.js';
import { executePlan, buttonUp } from '../capabilities/execution/CdpExecutor.js';
import type { Page } from 'playwright-core';
import { abortableSleep } from '../core/abortRegistry.js';

const pause = (_page: Page, min: number, max: number, signal?: AbortSignal) => abortableSleep(min + Math.random() * (max - min), signal);

/**
 * Run `work` while the page paints as a page on screen does. A hidden tab paints about once a second and answers a mouse
 * move only then, so a drag, which waits for every answer, took over a minute there. A tab being captured paints in full.
 */
async function painting<T>(page: Page, work: () => Promise<T>): Promise<T> {
  const start = async () => {
    const cdp = await page.context().newCDPSession(page);
    cdp.on('Page.screencastFrame', ({ sessionId }) => { void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined); });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 1, maxWidth: 16, maxHeight: 16 }).catch(() => undefined);
    return cdp;
  };
  const cdp = await start().catch(() => undefined); // not Chromium: no such thing as a throttled hidden tab
  try { return await work(); }
  finally { await cdp?.detach().catch(() => undefined); } // the capture ends with its session
}

/**
 * Drag with the button already held, the way a hand does it: a quick start that slows into the target, a few pixels
 * past it and back, a slight wobble across the path, a short hold before letting go. Ends with the button still down so
 * the caller can check the result first; `release` lets go. Any direction: a horizontal slider moves exactly as before
 * (overshoot along x, wobble in y); a vertical or diagonal drag overshoots along its own path.
 */
export async function dragTo(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, options: { signal?: AbortSignal } = {}): Promise<{ x: number; y: number }> {
  return await painting(page, () => dragPath(page, from, to, options.signal));
}

async function dragPath(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, signal?: AbortSignal): Promise<{ x: number; y: number }> {
  const points = planDrag(from, to, Math.random);
  await executePlan(page, {kind:'pointer', mode:'drag', points}, {signal});
  const {x, y} = points[points.length - 1];
  return {x, y};
}

/** Small corrective move while still holding, as when a person sees they stopped short. */
export async function nudge(page: Page, from: { x: number; y: number }, dx: number): Promise<{ x: number; y: number }> {
  await pause(page, 120, 260);
  const points = planNudge(from, dx, Math.random);
  await executePlan(page, {kind:'pointer', mode:'nudge', points});
  return { x: from.x + dx, y: from.y };
}

export async function release(page: Page, signal?: AbortSignal): Promise<void> {
  try {
    await pause(page, 110, 280, signal);
  } finally {
    await buttonUp(page).catch(() => undefined);
  }
}
