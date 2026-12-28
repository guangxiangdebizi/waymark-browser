import type { CapabilityManifest } from '../../core/options.js';

export type ScrollRequest = {
  x: number; y: number; viewport: { width: number; height: number } | null; purpose: 'action' | 'idle' | 'restore';
};
export type WheelStep = { x: number; y: number; dt: number };
export interface ScrollModel {
  manifest: CapabilityManifest;
  planScroll(request: ScrollRequest): WheelStep[] | Promise<WheelStep[]>;
}

/** Bound each jump to a fraction of a viewport. Integer deltas stay integer, including on the final step. */
export function planScroll({ x, y, viewport }: ScrollRequest): WheelStep[] {
  const height = viewport?.height || 720, width = viewport?.width || 1280;
  const count = Math.max(1, Math.min(32, Math.ceil(4 * Math.max(Math.abs(x) / width, Math.abs(y) / height))));
  const offset = (v: number, i: number) => i === count ? v : Math.trunc(v * i / count);
  return Array.from({length:count}, (_,i) => ({
    x: offset(x,i+1)-offset(x,i), y: offset(y,i+1)-offset(y,i), dt: i+1 === count ? 0 : 16
  }));
}

export const incrementalScroll: ScrollModel & {invoke(request: ScrollRequest): Promise<WheelStep[]>} = {
  manifest: {id:'action.scroll.incremental', version:'1.0.0', kind:'action', runtime:'node',
    dataEgress:'local-only', description:'Viewport-bounded wheel steps'},
  planScroll, invoke: async request => planScroll(request)
};

export async function scrollSteps(request: ScrollRequest, model?: ScrollModel): Promise<WheelStep[]> {
  if (model) {
    try {
      const steps = await model.planScroll(structuredClone(request));
      if (!Array.isArray(steps) || !steps.length || steps.length > 64) throw new Error();
      let x = 0, y = 0, elapsed = 0;
      for (const s of steps) {
        elapsed += s.dt;
        if (![s.x,s.y,s.dt].every(Number.isFinite) || s.dt < 0 || elapsed > 1500 ||
            (s.x && Math.sign(s.x) !== Math.sign(request.x)) ||
            (s.y && Math.sign(s.y) !== Math.sign(request.y))) throw new Error();
        x += s.x; y += s.y;
      }
      if (Math.abs(request.x-x)<1e-6 && Math.abs(request.y-y)<1e-6) return steps;
    } catch { /* No event has been sent; only planning can fall back safely. */ }
  }
  return planScroll(request);
}
