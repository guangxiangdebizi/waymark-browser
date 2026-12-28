import { pageInput } from './device.js';
import { swipe } from './TouchExecutor.js';
import type { CapabilityRegistry } from '../../capabilities/CapabilityRegistry.js';
import type { AppConfig } from '../../core/options.js';
import type { Page } from 'playwright-core';
import { scrollSteps, type ScrollModel, type ScrollRequest } from '../../capabilities/providers/scrollPlan.js';
import { wheel } from '../../capabilities/execution/CdpExecutor.js';
import { abortableSleep } from '../../core/abortRegistry.js';

export async function deliverScroll(page: Page, x: number, y: number, purpose: ScrollRequest['purpose'],
  model?: ScrollModel, signal?: AbortSignal, sent?: (dy: number) => void, point?: { x:number; y:number }, beforeNext?: (sent: { x:number; y:number }) => Promise<boolean>) {
  if (pageInput(page) === 'touch') {
    await swipe(page, x, y, point, signal);
    sent?.(y);
    return;
  }
  const steps = await scrollSteps({x,y,purpose,viewport:page.viewportSize?.() ?? null},model);
  const all = { x: 0, y: 0 };
  for (const [i, step] of steps.entries()) {
    if (i && beforeNext && !await beforeNext(all)) return;
    if (signal?.aborted) return;
    await wheel(page,step.x,step.y);
    all.x += step.x; all.y += step.y;
    sent?.(step.y);
    if (step.dt) await abortableSleep(step.dt,signal);
  }
}

export function activeScroll(state: { config: AppConfig; capabilities: CapabilityRegistry }): ScrollModel | undefined {
  const id = state.config.capabilities.scroll;
  return id ? state.capabilities.get(id) as unknown as ScrollModel : undefined;
}
