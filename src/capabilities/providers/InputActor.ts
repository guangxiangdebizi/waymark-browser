import type { Page } from 'playwright-core';
import { clickPointer, executePlan } from '../execution/CdpExecutor.js';
import { COMMON_HABITS, pageHabits } from '../../core/profileHabits.js';
import { planPointerPath } from './pointerPlan.js';
export { clickPointer, movePointer } from '../execution/CdpExecutor.js';
import { POINTER_BUTTONS, type CapabilityManifest, type PointerActor, type PointerInput } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
export type { PointerActor, PointerInput };

/** `signal` lets idle movement be cut short the moment the agent acts. */
export class InputActor implements PointerActor {
  readonly manifest: CapabilityManifest = { id: 'action.pointer.bezier', version: '0.1.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'Curved pointer paths timed by distance and target size, in the way of the profile.' };
  readonly buttons = POINTER_BUTTONS;
  private positions = new WeakMap<Page, { x: number; y: number }>();
  constructor(private options: { minSteps: number; maxSteps: number; minDelayMs: number; maxDelayMs: number }) {}
  position(page: Page): { x: number; y: number } | undefined { return this.positions.get(page); }
  place(page: Page, point: { x: number; y: number }): void { this.positions.set(page, point); }
  async invoke(input: PointerInput): Promise<void> {
    await this.move(input);
    await this.press(input);
  }

  async press({ page, x, y, button, signal }: PointerInput): Promise<void> {
    if (signal?.aborted) {
      if (signal.reason instanceof WaymarkError) throw signal.reason;
      return;
    }
    await clickPointer(page, x, y, this.integer(20, 65), button);
  }

  async move({ page, x, y, signal, target }: PointerInput): Promise<void> {
    const start = this.positions.get(page) ?? { x: 0, y: 0 };
    const points = planPointerPath(start, { x, y }, this.options, Math.random, { ...(pageHabits(page) ?? COMMON_HABITS), target });
    await executePlan(page, { kind: 'pointer', mode: 'move', points }, { signal }, point => this.place(page, point));
  }
  private integer(min: number, max: number): number { return Math.floor(min + Math.random() * (max - min + 1)); }
}
