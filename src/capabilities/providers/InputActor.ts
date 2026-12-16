import type { Page } from 'playwright-core';
import type { CapabilityManifest, PointerActor, PointerInput } from '../../core/options.js';
export type { PointerActor, PointerInput };

/**
 * How long a mouse move may take to be answered. A tab that is not on screen paints about once a second, and Chromium
 * answers many of its moves only after painting, although the page has had them all along: waiting for every answer made
 * one click there take 10 s and more, with a second between moves. They reach the page in the order they were sent.
 */
const MOVE_ANSWER_MS = 50;

/** Move the pointer with no button held. (A drag waits for every answer: Playwright looks for a native drag there.) */
export async function movePointer(page: Page, x: number, y: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try { await Promise.race([page.mouse.move(x, y), new Promise<void>(resolve => { timer = setTimeout(resolve, MOVE_ANSWER_MS); })]); }
  finally { clearTimeout(timer); }
}

/** Click at (x, y). Not page.mouse.click: that waits for the answer to a move of its own. */
export async function clickPointer(page: Page, x: number, y: number, holdMs: number): Promise<void> {
  await movePointer(page, x, y);
  await page.mouse.down();
  try { await page.waitForTimeout(holdMs); } finally { await page.mouse.up(); }
}

/** `signal` lets idle movement be cut short the moment the agent acts. */
export class InputActor implements PointerActor {
  readonly manifest: CapabilityManifest = { id: 'action.pointer.bezier', version: '0.1.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'Configurable curved pointer trajectory with local timing.' };
  private positions = new WeakMap<Page, { x: number; y: number }>();
  constructor(private options: { minSteps: number; maxSteps: number; minDelayMs: number; maxDelayMs: number }) {}
  position(page: Page): { x: number; y: number } | undefined { return this.positions.get(page); }
  place(page: Page, point: { x: number; y: number }): void { this.positions.set(page, point); }
  async invoke(input: PointerInput): Promise<void> {
    await this.move(input);
    if (input.signal?.aborted) return;
    await clickPointer(input.page, input.x, input.y, this.integer(20, 65));
  }

  async move({ page, x, y, signal }: PointerInput): Promise<void> {
    const start = this.positions.get(page) ?? { x: 0, y: 0 };
    const steps = this.integer(this.options.minSteps, this.options.maxSteps);
    const bend = (Math.random() - 0.5) * Math.min(160, Math.hypot(x - start.x, y - start.y) * 0.35);
    const length = Math.hypot(x - start.x, y - start.y) || 1;
    const control = { x: (start.x + x) / 2 - ((y - start.y) / length) * bend, y: (start.y + y) / 2 + ((x - start.x) / length) * bend };
    for (let i = 1; i <= steps; i++) {
      if (signal?.aborted) return;
      const t = i / steps;
      const eased = t * t * (3 - 2 * t);
      const u = 1 - eased;
      const point = { x: u * u * start.x + 2 * u * eased * control.x + eased * eased * x, y: u * u * start.y + 2 * u * eased * control.y + eased * eased * y };
      await movePointer(page, point.x, point.y);
      this.positions.set(page, point);
      await page.waitForTimeout(this.integer(this.options.minDelayMs, this.options.maxDelayMs));
    }
    this.positions.set(page, { x, y });
  }
  private integer(min: number, max: number): number { return Math.floor(min + Math.random() * (max - min + 1)); }
}
