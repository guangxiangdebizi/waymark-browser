import type { Page } from 'playwright-core';

const pause = (page: Page, min: number, max: number) => page.waitForTimeout(min + Math.random() * (max - min));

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
export async function dragTo(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return await painting(page, () => dragPath(page, from, to));
}

async function dragPath(page: Page, from: { x: number; y: number }, to: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  const duration = Math.min(1600, 420 + distance * 2.4 + Math.random() * 260);
  const overshoot = distance > 40 ? 2 + Math.random() * 6 : 0;
  // Unit vector of the drag (rightwards for a zero-length one) and the direction across it.
  const along = distance ? { x: (to.x - from.x) / distance, y: (to.y - from.y) / distance } : { x: 1, y: 0 };
  const across = { x: -along.y, y: along.x };
  const peak = { x: to.x + along.x * overshoot, y: to.y + along.y * overshoot };
  const steps = Math.max(12, Math.round(duration / 16));
  let wobble = 0;
  let at = from;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const eased = 1 - Math.pow(1 - t, 3);
    wobble = Math.max(-2.5, Math.min(2.5, wobble + (Math.random() - 0.5) * 0.9));
    const off = wobble * Math.sin(Math.PI * t);
    at = { x: from.x + (peak.x - from.x) * eased + across.x * off, y: from.y + (peak.y - from.y) * eased + across.y * off };
    await page.mouse.move(at.x, at.y);
    await page.waitForTimeout(duration / steps * (0.6 + Math.random() * 0.8));
  }
  if (overshoot) {
    await pause(page, 60, 160);
    const back = Math.max(3, Math.round(overshoot * 1.5));
    for (let i = 1; i <= back; i++) {
      at = { x: peak.x + (to.x - peak.x) * (i / back), y: peak.y + (to.y - peak.y) * (i / back) };
      await page.mouse.move(at.x, at.y);
      await page.waitForTimeout(18 + Math.random() * 22);
    }
  }
  return at;
}

/** Small corrective move while still holding, as when a person sees they stopped short. */
export async function nudge(page: Page, from: { x: number; y: number }, dx: number): Promise<{ x: number; y: number }> {
  const steps = Math.max(3, Math.round(Math.abs(dx) / 2));
  let at = from;
  await pause(page, 120, 260);
  for (let i = 1; i <= steps; i++) {
    at = { x: from.x + dx * (i / steps), y: from.y };
    await page.mouse.move(at.x, at.y);
    await page.waitForTimeout(20 + Math.random() * 25);
  }
  return at;
}

export async function release(page: Page): Promise<void> {
  await pause(page, 110, 280);
  await page.mouse.up();
}
