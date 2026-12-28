import type { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { percentile } from './biometrics.js';

/**
 * Where the time of an action goes. The runtime is measured from outside: its own methods are wrapped, so nothing in
 * src/ knows of the benchmark. A stage inside another one is counted once, as the outer one.
 *   probe      finding the target and checking what it is
 *   pace       the pause of a person before an action
 *   pointer    moving, pressing, letting go
 *   type       keys
 *   capture    looking at the page for the reply and for the ledger
 *   challenge  asking whether a challenge has appeared
 *   settle     the rest: waiting for the page to react, and checks of the result
 */
export const STAGES = ['probe', 'pace', 'pointer', 'type', 'capture', 'challenge', 'settle'] as const;
export type Stage = typeof STAGES[number];
type Owner = Record<string, unknown>;

export class StageClock {
  private readonly samples = new Map<Stage | 'total', number[]>([...STAGES, 'total' as const].map(stage => [stage, []]));
  private current: Map<Stage, number> | undefined;
  private depth = 0;

  constructor(runtime: BrowserRuntime) {
    const inner = runtime as unknown as { s: Owner & { ops: Owner; capabilities: unknown }; guards: { observation: Owner; safetyGate: Owner } }, { s, guards } = inner;
    this.wrap(s, 'pace', 'pace');
    this.wrap(s, 'pointerInvoke', 'pointer'); this.wrap(s, 'pointerMove', 'pointer');
    this.wrap(s, 'typeText', 'type');
    this.wrap(s, 'captureDone', 'capture'); this.wrap(s, 'capturePage', 'capture'); this.wrap(s.ops, 'changes', 'capture');
    this.wrap(s, 'settledHook', 'challenge'); this.wrap(s, 'recheckHook', 'challenge');
    this.wrap(guards.observation, 'readProgressSnapshot', 'probe'); this.wrap(guards.observation, 'probeTargetFacts', 'probe');
    this.wrap(guards.safetyGate, 'enforceBeforeAction', 'probe');
  }

  private wrap(owner: Owner, name: string, stage: Stage): void {
    const original = owner[name] as (...args: unknown[]) => unknown;
    if (typeof original !== 'function') throw new Error(`The runtime has no ${name} to measure any more; correct benchmarks/control-suite/stages.ts.`);
    owner[name] = async (...args: unknown[]) => {
      if (!this.current || this.depth) return await original.apply(owner, args);
      const from = performance.now(), into = this.current;
      this.depth++;
      try { return await original.apply(owner, args); }
      finally { this.depth--; into.set(stage, (into.get(stage) ?? 0) + performance.now() - from); }
    };
  }

  /** One action, alone: stages of two at once could not be told apart. */
  async time<T>(work: () => Promise<T>): Promise<T> {
    const own = this.current = new Map<Stage, number>(), from = performance.now();
    try { return await work(); }
    finally {
      this.current = undefined;
      const total = performance.now() - from, known = [...own.values()].reduce((sum, ms) => sum + ms, 0);
      own.set('settle', Math.max(0, total - known));
      this.samples.get('total')!.push(total);
      for (const stage of STAGES) this.samples.get(stage)!.push(own.get(stage) ?? 0);
    }
  }

  report() {
    return Object.fromEntries([...this.samples].map(([stage, values]) => [stage, { n: values.length, p50: percentile(values, 0.5), p95: values.length >= 20 ? percentile(values, 0.95) : undefined }]));
  }
}
