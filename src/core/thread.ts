import { Worker } from 'node:worker_threads';
import { WaymarkError, type ErrorCode } from '../errors.js';

type Failed = { name: string; message: string; stack?: string; code?: string; data?: Record<string, unknown> };

// Resolve the ESM loader from this package, not the worker's cwd or tsx's CommonJS wrapper.
const LOADER = import.meta.url.endsWith('.ts') ? import.meta.resolve('tsx/esm/api') : undefined;
const ENTRY = `const { parentPort, workerData: { module, name, args, loader } } = require('node:worker_threads');
(loader ? import(loader).then(api => api.register()) : Promise.resolve())
  .then(() => import(module)).then(found => found[name](...args)).then(value => parentPort.postMessage({ value }),
  error => parentPort.postMessage({ failed: { name: error?.name ?? 'Error', message: error?.message ?? String(error), stack: error?.stack, code: error?.code, data: error?.data } }));`;

/**
 * Runs an exported function of a module in a thread of its own (#262). One thread answers every request, so whoever reads,
 * writes or removes a whole folder there holds up everybody; here such work can stay as simple as a script. What goes in
 * and comes out is copied, and an error arrives as it was thrown. `module` is the URL of a module or a name like `node:fs`.
 */
export const inThread = <Work extends (...args: never[]) => unknown>(module: string, name: string, ...args: Parameters<Work>): Promise<Awaited<ReturnType<Work>>> =>
  inThreadUntil<Work>(undefined, module, name, ...args);

/** The same for work that may be given up: the thread ends at once, wherever it is, and what the signal says is the error. */
export async function inThreadUntil<Work extends (...args: never[]) => unknown>(stop: AbortSignal | undefined, module: string, name: string, ...args: Parameters<Work>): Promise<Awaited<ReturnType<Work>>> {
  stop?.throwIfAborted();
  const worker = new Worker(ENTRY, { eval: true, workerData: { module, name, args, loader: LOADER } });
  let give = () => {};
  try {
    const answer = await new Promise<{ value: Awaited<ReturnType<Work>>; failed?: Failed }>((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`The thread for ${name} ended with code ${code} and no answer.`)));
      give = () => reject(stop!.reason as Error);
      stop?.addEventListener('abort', give, { once: true });
    });
    if (answer.failed) throw thrown(answer.failed);
    return answer.value;
  } finally { stop?.removeEventListener('abort', give); void worker.terminate(); }
}

function thrown({ name, message, stack, code, data }: Failed): Error {
  const error = name === 'WaymarkError' ? new WaymarkError(code as ErrorCode, message, data) : Object.assign(new Error(message), { name }, code === undefined ? {} : { code });
  if (stack) error.stack = stack;
  return error;
}
