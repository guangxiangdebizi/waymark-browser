import { Worker } from 'node:worker_threads';
import { WaymarkError, type ErrorCode } from '../errors.js';

type Failed = { name: string; message: string; stack?: string; code?: string; data?: Record<string, unknown> };

// Resolve the ESM loader from this package, not the worker's cwd or tsx's CommonJS wrapper.
const LOADER = import.meta.url.endsWith('.ts') ? import.meta.resolve('tsx/esm/api') : undefined;
const ENTRY = `const { parentPort, workerData: { loader } } = require('node:worker_threads');
const ready = loader ? import(loader).then(api => api.register()) : Promise.resolve();
parentPort.on('message', ({ module, name, args }) => ready
  .then(() => import(module)).then(found => found[name](...args)).then(value => parentPort.postMessage({ value }),
  error => parentPort.postMessage({ failed: { name: error?.name ?? 'Error', message: error?.message ?? String(error), stack: error?.stack, code: error?.code, data: error?.data } })));`;
const thread = (): Worker => new Worker(ENTRY, { eval: true, workerData: { loader: LOADER } });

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
  const worker = thread();
  try { return valueOf(await answerOf<Awaited<ReturnType<Work>>>(worker, stop, module, name, args)); } finally { void worker.terminate(); }
}

interface Answer<T> { value: T; failed?: Failed }
/** One call of a thread that has nothing else to do. */
async function answerOf<T>(worker: Worker, stop: AbortSignal | undefined, module: string, name: string, args: readonly unknown[]): Promise<Answer<T>> {
  let undo = () => {};
  try {
    return await new Promise<Answer<T>>((resolve, reject) => {
      const ended = (code: number) => reject(new Error(`The thread for ${name} ended with code ${code} and no answer.`)), give = () => reject(stop!.reason as Error);
      undo = () => { worker.off('message', resolve).off('error', reject).off('exit', ended); stop?.removeEventListener('abort', give); };
      worker.on('message', resolve).on('error', reject).on('exit', ended);
      stop?.addEventListener('abort', give, { once: true });
      worker.postMessage({ module, name, args });
    });
  } finally { undo(); }
}
function valueOf<T>({ failed, value }: Answer<T>): T { if (failed) throw thrown(failed); return value; }

/** From then on a call counts as one that waits for something, such as a share that is gone. */
const LONG_MS = 1000;
/** A thread without a call for so long ends. */
const IDLE_MS = 60_000;

/**
 * For short calls that come again and again (#484): to start a thread costs some fifty times what they do. They follow each
 * other in one that stays. When one of them takes long, the others go on in another, so it holds up nobody.
 */
export class StandingThread {
  private free?: { worker: Worker; end: NodeJS.Timeout };
  private readonly waiting: Array<() => void> = [];
  private quick = false;

  constructor(private readonly long = LONG_MS, private readonly idle = IDLE_MS) {}

  async until<Work extends (...args: never[]) => unknown>(stop: AbortSignal | undefined, module: string, name: string, ...args: Parameters<Work>): Promise<Awaited<ReturnType<Work>>> {
    if (this.quick) await new Promise<void>(go => { this.waiting.push(go); });
    this.quick = true;
    let ours = true;
    const next = () => { if (!ours) return; ours = false; const go = this.waiting.shift(); if (go) go(); else this.quick = false; };
    const late = setTimeout(next, this.long).unref(), { worker = this.begin(), end } = this.free ?? {};
    this.free = undefined;
    clearTimeout(end);
    worker.ref();
    let whole = false;
    try {
      stop?.throwIfAborted();
      const answer = await answerOf<Awaited<ReturnType<Work>>>(worker, stop, module, name, args);
      whole = true;
      return valueOf(answer);
    } finally {
      clearTimeout(late);
      if (whole && !this.free) this.keep(worker); else void worker.terminate();
      next();
    }
  }

  /** One that ends while nobody asks it anything is not asked again: it would never answer. */
  private begin(): Worker {
    const worker = thread();
    return worker.on('error', () => undefined).on('exit', () => { if (this.free?.worker !== worker) return; clearTimeout(this.free.end); this.free = undefined; });
  }

  private keep(worker: Worker): void {
    worker.unref();
    const end = setTimeout(() => { this.free = undefined; void worker.terminate(); }, this.idle).unref();
    this.free = { worker, end };
  }
}

function thrown({ name, message, stack, code, data }: Failed): Error {
  const error = name === 'WaymarkError' ? new WaymarkError(code as ErrorCode, message, data) : Object.assign(new Error(message), { name }, code === undefined ? {} : { code });
  if (stack) error.stack = stack;
  return error;
}
