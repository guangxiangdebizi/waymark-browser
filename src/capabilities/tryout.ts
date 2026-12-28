import type { CapabilityProvider } from '../core/options.js';
import type { CapabilitySlot } from './slots.js';

/**
 * Guarding and trying plaza providers (#126). A provider from the plaza runs inside Waymark's own process or as a
 * child process; when one throws, the slot's built-in provider answers in its place and the failure is reported, so a
 * broken provider never breaks the agent's step. A try-out calls the provider on a fixed local sample, with no page.
 */

export interface ProviderFailure { at: string; method: string; message: string }

/**
 * Wraps every method of a model so a failure is reported. The built-in provider answers in its place when it has the
 * same method (delay, plan, scoreContent, ...); otherwise the error goes on to the adapter, whose own fallback is the
 * built-in one too (a pointer model falls back to the built-in path).
 */
export function reportFailures<T extends object>(model: T, report: (failure: ProviderFailure) => void, builtin: () => object | undefined = () => undefined): T {
  return new Proxy(model, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function' || key === 'constructor' || key === 'close') return value;
      return function (this: unknown, ...args: unknown[]) {
        const fail = (error: unknown) => {
          report({ at: new Date().toISOString(), method: String(key), message: error instanceof Error ? error.message : String(error) });
          const other = builtin() as Record<PropertyKey, unknown> | undefined;
          if (other && typeof other[key] === 'function') return (other[key] as (...a: unknown[]) => unknown).apply(other, args);
          throw error;
        };
        try {
          const out = value.apply(target, args);
          return out && typeof (out as Promise<unknown>).then === 'function' ? (out as Promise<unknown>).catch(fail) : out;
        } catch (error) { return fail(error); }
      };
    }
  });
}

/** The provider, with the slot's built-in one answering any call it fails. */
export function withFallback<T extends CapabilityProvider<any, any>>(provider: T, builtin: () => CapabilityProvider<any, any> | undefined, report: (failure: ProviderFailure) => void): T {
  return new Proxy(provider, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function' || key === 'constructor' || key === 'close') return value;
      return function (this: unknown, ...args: unknown[]) {
        const instead = (error: unknown) => {
          report({ at: new Date().toISOString(), method: String(key), message: error instanceof Error ? error.message : String(error) });
          const other = builtin() as unknown as Record<PropertyKey, unknown> | undefined;
          if (other && typeof other[key] === 'function') return (other[key] as (...a: unknown[]) => unknown).apply(other, args);
          throw error;
        };
        try {
          const out = value.apply(target, args);
          return out && typeof (out as Promise<unknown>).then === 'function' ? (out as Promise<unknown>).catch(instead) : out;
        } catch (error) { return instead(error); }
      };
    }
  });
}

export interface TryResult { ok: boolean; ms: number; summary: string; error?: string }

/** One sample call per slot, on fixed local data. What counts as a good answer is checked here, not trusted. */
const SAMPLES: Partial<Record<CapabilitySlot, (model: any) => Promise<string>>> = {
  async pointer(model) {
    if (typeof model.trajectory !== 'function') throw new Error('no trajectory()');
    const points = await model.trajectory({ from: { x: 40, y: 40 }, to: { x: 640, y: 360 }, viewport: { width: 1280, height: 720 }, purpose: 'click' });
    if (!Array.isArray(points) || !points.length || points.some((p: any) => !Number.isFinite(p?.x) || !Number.isFinite(p?.y))) throw new Error('the path is not a list of finite points');
    const ms = points.reduce((sum: number, p: any) => sum + (Number.isFinite(p.dt) ? p.dt : 0), 0);
    return `${points.length} points, ${Math.round(ms)} ms, ends at ${Math.round(points.at(-1).x)},${Math.round(points.at(-1).y)}`;
  },
  async pacing(model) {
    const ms = await model.delay({ kind: 'click', sinceObservedMs: 120, shownLines: 40, commit: true });
    if (!Number.isFinite(ms) || ms < 0) throw new Error('the delay is not a number of milliseconds');
    return `waits ${Math.round(ms)} ms`;
  },
  async idle(model) {
    const steps = await model.plan({
      viewport: { width: 1280, height: 720 }, pointer: { x: 400, y: 300 }, sinceAgentMs: 4000, scroll: { y: 0, maxY: 3200 },
      allow: { click: false, scroll: true, visit: false }, spots: [{ x: 300, y: 200 }], text: [{ x: 120, y: 160, width: 720, height: 22 }], fresh: [], links: []
    });
    if (!Array.isArray(steps)) throw new Error('the plan is not a list of steps');
    return `${steps.length} steps`;
  },
  async keyboard(model) {
    const steps = await (model.planTyping ?? model.type)?.call(model, { text: 'hello world' });
    if (!Array.isArray(steps)) throw new Error('no typing plan');
    return `${steps.length} keys`;
  },
  async 'discriminator.content'(model) {
    const score = await (model.scoreContent ?? model.invoke).call(model, { url: 'https://example.test/post', text: 'Thanks for the clear write-up, the second chart answered my question.', action: 'fill' });
    if (typeof score?.allowAction !== 'boolean') throw new Error('the answer has no allowAction');
    return `allowAction ${score.allowAction}, quality ${score.quality}`;
  },
  async 'discriminator.risk'(model) {
    const risk = await (model.assessRisk ?? model.invoke).call(model, { url: 'https://example.test/', title: 'Too many requests', text: 'Too many requests. Please try again later.', httpStatus: 429 });
    if (typeof risk?.state !== 'string') throw new Error('the answer has no state');
    return `state ${risk.state}${risk.haltWrites ? ', stops writes' : ''}`;
  }
};

export async function tryProvider(slot: CapabilitySlot, model: unknown, timeoutMs = 5000): Promise<TryResult> {
  const sample = SAMPLES[slot];
  const started = Date.now();
  if (!sample) return { ok: false, ms: 0, summary: '', error: `No local sample for the ${slot} slot yet; activate it and watch the next steps instead.` };
  let timer: NodeJS.Timeout | undefined;
  try {
    const summary = await Promise.race([sample(model), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs); })]);
    return { ok: true, ms: Date.now() - started, summary };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, summary: '', error: error instanceof Error ? error.message : String(error) };
  } finally { clearTimeout(timer); }
}
