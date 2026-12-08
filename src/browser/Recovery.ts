import { setTimeout as sleep } from 'node:timers/promises';

// Leave time for the HTTP transport to serialize and send the degraded response.
export const RECOVERY_BUDGET_MS = 14_800;
export const SELF_HEAL_MS = 30_000;

export async function recover<T>(attempt: (signal: AbortSignal) => Promise<T>, budget = RECOVERY_BUDGET_MS, retry = [0, 500, 1000, 2000, 4000, 4000]): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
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
  try { return await Promise.race([run(), deadline]); }
  finally { clearTimeout(timer!); controller.abort(); }
}
