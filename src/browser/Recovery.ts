import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserContext } from 'playwright-core';

// Leave time for the HTTP transport to serialize and send the degraded response.
export const RECOVERY_BUDGET_MS = 14_800;
export const SELF_HEAL_MS = 30_000;

export interface ReconnectTransaction {
  commit(): Promise<void>;
  dispose(): Promise<void>;
}

const deadlines = new WeakMap<AbortSignal, number>();
const transactions = new WeakMap<BrowserContext, ReconnectTransaction>();

/** Remaining milliseconds in a recover() attempt's budget, or fallbackMs for plain signals (#77). */
export function recoveryRemainingMs(signal?: AbortSignal, fallbackMs = RECOVERY_BUDGET_MS): number {
  const until = signal ? deadlines.get(signal) : undefined;
  return until === undefined ? fallbackMs : Math.max(0, until - Date.now());
}

/** Attach deferred commit/dispose lifecycle hooks to a reconnected context without altering RuntimeDriver.reconnect's return type (#77). */
export function attachReconnectTransaction(context: BrowserContext, tx: ReconnectTransaction): BrowserContext {
  transactions.set(context, tx);
  return context;
}

/** Take and consume the reconnect transaction attached to `context`, if any. */
export function takeReconnectTransaction(context: BrowserContext): ReconnectTransaction | undefined {
  const tx = transactions.get(context);
  if (tx) transactions.delete(context);
  return tx;
}

export async function recover<T>(attempt: (signal: AbortSignal) => Promise<T>, budget = RECOVERY_BUDGET_MS, retry = [0, 500, 1000, 2000, 4000, 4000]): Promise<T> {
  const controller = new AbortController();
  deadlines.set(controller.signal, Date.now() + budget);
  let timer: ReturnType<typeof setTimeout>;
  let succeeded = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Browser recovery exceeded ${budget} ms`);
      controller.abort(error);
      reject(error);
    }, budget);
  });
  const run = async () => {
    let error: unknown;
    for (const pause of retry) {
      if (pause) await sleep(pause, undefined, { signal: controller.signal });
      controller.signal.throwIfAborted();
      try { return await attempt(controller.signal); }
      catch (cause) { error = cause; }
    }
    throw error ?? new Error('Browser recovery failed');
  };
  try {
    const result = await Promise.race([run(), deadline]);
    succeeded = true;
    return result;
  } finally {
    clearTimeout(timer!);
    if (!succeeded) controller.abort();
  }
}
