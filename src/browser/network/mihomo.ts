import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWriteFile } from '../../core/atomicWrite.js';
import { isOwnLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { CoreError, codeIntegrityProbe, exitFailure, failure, spawnFailure, type PolicyProbe } from './coreFailure.js';

export const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');

/** A body larger than the caller's bound. */
export class ResponseTooLarge extends RangeError {
  constructor() { super('Response too large'); this.name = 'ResponseTooLarge'; }
}

/** Reads at most `limit` bytes; `progress` runs after every chunk (a stall watchdog re-arms on it). */
export async function readLimited(response: Response, limit: number, signal?: AbortSignal, progress?: () => void): Promise<Buffer> {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(response.ok ? 'the answer is empty' : `HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, length);
      if ((length += value.length) > limit) throw new ResponseTooLarge();
      chunks.push(Buffer.from(value));
      progress?.();
    }
  } catch (error) { void reader.cancel().catch(() => undefined); throw error; }
  finally { signal?.removeEventListener('abort', abort); reader.releaseLock(); }
}

export async function atomicWrite(path: string, value: Buffer | string, mode = 0o600): Promise<void> {
  await atomicWriteFile(path, value, { mode });
}

/** Free ports. One that somebody here was given and does not listen on yet looks free to the system, and may not be given twice. */
export async function loopbackPorts(count: number): Promise<number[]> {
  const found = new Set<number>();
  while (found.size < count) {
    const sockets = Array.from({ length: count - found.size }, () => createServer());
    try {
      const ports = await Promise.all(sockets.map(socket => new Promise<number>((resolve, reject) => {
        socket.once('error', reject);
        socket.listen(0, '127.0.0.1', () => resolve((socket.address() as { port: number }).port));
      })));
      for (const port of ports) if (!isOwnLoopbackPort(port)) found.add(port);
    } finally { await Promise.all(sockets.map(socket => new Promise<void>(resolve => socket.close(() => resolve())))); }
  }
  return [...found];
}

export interface Core {
  /** `patience`: how long to wait for the answer, in ms, where that depends on what is asked. */
  request(path: string, data?: object, method?: 'GET' | 'PUT' | 'DELETE', patience?: number): Promise<Response>;
  stop(): Promise<void>;
}

/** Closes what is still open through one listener; other listeners keep their connections. */
export async function dropConnections(core: Core, inbound: string): Promise<void> {
  const listed = await core.request('/connections').then(response => response.ok ? response.json() : undefined).catch(() => undefined) as { connections?: Array<{ id: string; metadata?: { inboundName?: string } }> } | undefined;
  const open = (listed?.connections ?? []).filter(item => item.metadata?.inboundName === inbound);
  await Promise.all(open.map(item => core.request(`/connections/${encodeURIComponent(item.id)}`, undefined, 'DELETE').catch(() => undefined)));
}

export type LaunchCore = (options: { cwd: string; file: string; port: number; listenerPorts?: number[]; secret: string; crashed: () => void; signal: AbortSignal }) => Promise<Core>;

export interface StartOptions {
  /** An operator-approved binary's pin, checked before every launch (network.core.binary). */
  sha256?: string;
  /** How long the controller has to answer after the process starts (default 10 s). */
  readyMs?: number;
  spawn?: (file: string, args: string[], options: { windowsHide: boolean; stdio: 'ignore' }) => ChildProcess;
  policyProbe?: PolicyProbe;
}

// Controller readiness alone does not guarantee that a profile can connect to its proxy.
async function listenersReady(ports: number[], signal: AbortSignal): Promise<boolean> {
  const states = await Promise.all(ports.map(port => new Promise<boolean>(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port, signal });
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready); };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(500, () => finish(false));
  })));
  return states.every(Boolean);
}

async function verifyPinned(binary: string, expected: string): Promise<void> {
  const bytes = await readFile(binary).catch((error: NodeJS.ErrnoException) => {
    throw new CoreError(failure({ stage: 'verify', cause: 'missing', ...(error.code === 'ENOENT' ? { code: 'ENOENT' } : {}), permanent: true }));
  });
  if (sha256(bytes) !== expected) throw new CoreError(failure({ stage: 'verify', cause: 'integrity', permanent: true }));
}

/**
 * Starts the core and waits for its controller. Each way of not becoming ready is told apart (issue #56): the OS
 * refusing the process (stage spawn), the process ending early (stage exit, with its exit status) and a process that
 * never answers (stage ready). The launch arguments and the binary's path never leave this function.
 */
export function startMihomo(binary: string, options: StartOptions = {}): LaunchCore {
  const start = options.spawn ?? spawn;
  const probe = options.policyProbe ?? codeIntegrityProbe;
  return async ({ cwd, file, port, listenerPorts = [], secret, crashed, signal }) => {
    signal.throwIfAborted();
    if (options.sha256) await verifyPinned(binary, options.sha256);
    const since = Date.now();
    let child: ChildProcess;
    try { child = start(binary, ['-d', cwd, '-f', file], { windowsHide: true, stdio: 'ignore' }); }
    catch (error) { throw new CoreError(await spawnFailure(error, binary, since, probe)); }
    let stopping = false, ready = false;
    let ended: { error?: unknown; code?: number | null; signal?: NodeJS.Signals | null } | undefined;
    const done = new Promise<void>(resolve => {
      const end = (state: NonNullable<typeof ended>) => { if (ended) return; ended = state; if (!stopping && ready) crashed(); resolve(); };
      child.once('exit', (code, sig) => end({ code, signal: sig }));
      child.once('error', error => end({ error }));
    });
    const request: Core['request'] = (path, data, method = data ? 'PUT' : 'GET', patience = 7000) => fetch(`http://127.0.0.1:${port}${path}`, {
      method, redirect: 'error', headers: { authorization: `Bearer ${secret}`, ...(data ? { 'content-type': 'application/json' } : {}) },
      body: data && JSON.stringify(data), signal: AbortSignal.any([signal, AbortSignal.timeout(patience)])
    });
    const stop = async () => { stopping = true; if (!ended) child.kill('SIGKILL'); await done; };
    const deadline = Date.now() + (options.readyMs ?? 10_000);
    try {
      while (!ended && Date.now() < deadline) {
        signal.throwIfAborted();
        const response = await request('/version').catch(() => undefined);
        if (!ended && response?.ok && (await response.json().catch(() => ({})) as { meta?: boolean }).meta &&
            await listenersReady(listenerPorts, signal) && !ended && !signal.aborted) {
          ready = true;
          return { request, stop };
        }
        await sleep(100, undefined, { signal });
      }
      if (!ended) throw new CoreError(failure({ stage: 'ready', cause: 'timeout', permanent: false }));
      const state = ended as NonNullable<typeof ended>;
      throw new CoreError(state.error !== undefined ? await spawnFailure(state.error, binary, since, probe) : await exitFailure(state.code ?? null, state.signal ?? null, binary, since, probe));
    } catch (error) { await stop(); throw error; }
  };
}
