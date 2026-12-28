import type { Page } from 'playwright-core';
import type { Recording, Target } from './biometrics.js';

/**
 * The task both arms do, in the layout of MacKenzie et al. (2001): 16 round targets of 30 px on a circle of 400 px,
 * each click across from the last; then a text; then a scroll. The page writes down every event it receives.
 */
const COUNT = 16, SIZE = 30, RADIUS = 200, CENTRE = { x: 400, y: 260 };
export const TEXT = 'The parcel for Anna arrived on Tuesday, but the box was open. Please send the second one to our new office; the old address closed in May. Thank You.';
export const SCROLL = 900;
const spot = (i: number): Target => ({ x: CENTRE.x + Math.round(RADIUS * Math.sin(2 * Math.PI * i / COUNT)), y: CENTRE.y - Math.round(RADIUS * Math.cos(2 * Math.PI * i / COUNT)), size: SIZE });
/** Across the circle and one further each time: 0, 8, 1, 9, 2 ... */
export const order = (rounds: number): number[] => Array.from({ length: rounds * COUNT + 1 }, (_, i) => ((i >> 1) + (i % 2) * COUNT / 2) % COUNT);

export function tappingPage(): string {
  const targets = Array.from({ length: COUNT }, (_, i) => { const at = spot(i); return `<button aria-label="Target ${i + 1}" style="left:${at.x - SIZE / 2}px;top:${at.y - SIZE / 2}px"></button>`; }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Tapping</title><style>body{margin:0;height:4000px} button{position:absolute;width:${SIZE}px;height:${SIZE}px;border-radius:50%;padding:0;border:1px solid #333} textarea{position:absolute;left:100px;top:520px;width:600px;height:60px;font:16px sans-serif}</style></head><body>
    ${targets}<textarea aria-label="Notes"></textarea><script>
    const log = window.recording = { moves: [], buttons: [], keys: [], wheel: [], trusted: 0, events: 0 };
    const seen = event => { log.events++; if (event.isTrusted) log.trusted++; return event.timeStamp; };
    const buttons = [...document.querySelectorAll('button')], on = (type, take) => addEventListener(type, take, { capture: true, passive: true });
    on('mousemove', e => log.moves.push({ t: seen(e), x: e.clientX, y: e.clientY }));
    for (const type of ['mousedown', 'mouseup']) on(type, e => { const target = buttons.indexOf(e.target); log.buttons.push({ t: seen(e), x: e.clientX, y: e.clientY, down: type === 'mousedown', ...(target < 0 ? {} : { target }) }); });
    for (const type of ['keydown', 'keyup']) on(type, e => log.keys.push({ t: seen(e), code: e.code, down: type === 'keydown', repeat: e.repeat }));
    on('wheel', e => log.wheel.push({ t: seen(e), dy: e.deltaY, mode: e.deltaMode }));
  </script></body></html>`;
}

/** How an arm does the parts of the task. Playwright's own functions with their defaults are the control. */
export interface Arm { id: string; title: string; page: Page; click(target: number): Promise<void>; type(text: string): Promise<void>; scroll(dy: number): Promise<void> }

export async function record(arm: Arm, rounds: number): Promise<Recording> {
  for (const target of order(rounds)) await arm.click(target);
  await arm.type(TEXT);
  await arm.scroll(SCROLL);
  // The wheel's last events, and those of a smooth scroll.
  await arm.page.waitForTimeout(500);
  const recorded = await arm.page.evaluate(() => (window as unknown as { recording: Omit<Recording, 'targets'> }).recording);
  return { ...recorded, targets: Array.from({ length: COUNT }, (_, i) => spot(i)) };
}
