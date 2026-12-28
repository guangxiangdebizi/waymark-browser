/** A bare DevTools connection to a browser on this computer: no Playwright, no Runtime domain, nothing sent by itself. */
export interface CdpMessage { method: string; params: Record<string, any>; sessionId?: string }

export interface CdpWire {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<any>;
  on(listener: (message: CdpMessage) => void): void;
  readonly open: boolean;
  /** Resolves when the connection is gone, whoever ended it. */
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * A browser that ended refuses at once. One that runs may say nothing for a while: on a busy Windows PC 4 to 7 seconds
 * after the Waymark before this one had left. That is no reason to close it.
 */
const CALL_MS = 15_000;

export interface CdpVersion { browser: string; webSocketDebuggerUrl: string }

export async function cdpVersion(port: number, timeoutMs = CALL_MS): Promise<CdpVersion> {
  const info = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })).json() as { Browser?: string; webSocketDebuggerUrl?: string };
  if (!info.webSocketDebuggerUrl) throw new Error(`Port ${port} has no DevTools endpoint`);
  return { browser: info.Browser ?? '', webSocketDebuggerUrl: info.webSocketDebuggerUrl };
}

export async function connectCdp(port: number, timeoutMs = CALL_MS): Promise<CdpWire> {
  const socket = new WebSocket((await cdpVersion(port, timeoutMs)).webSocketDebuggerUrl);
  const waiting = new Map<number, { ok(value: unknown): void; fail(error: Error): void; timer: NodeJS.Timeout }>();
  const listeners: Array<(message: CdpMessage) => void> = [];
  let next = 0, open = true, gone: () => void = () => undefined;
  const closed = new Promise<void>(resolve => { gone = resolve; });
  const end = () => {
    if (!open) return;
    open = false;
    for (const call of waiting.values()) { clearTimeout(call.timer); call.fail(new Error('The DevTools connection is closed')); }
    waiting.clear();
    gone();
  };
  socket.onmessage = event => {
    const message = JSON.parse(String(event.data)) as CdpMessage & { id?: number; result?: unknown; error?: { message?: string } };
    if (message.id === undefined) { for (const listener of listeners) listener(message); return; }
    const call = waiting.get(message.id);
    if (!call) return;
    waiting.delete(message.id);
    clearTimeout(call.timer);
    if (message.error) call.fail(new Error(message.error.message ?? 'DevTools error')); else call.ok(message.result);
  };
  socket.onclose = end;
  socket.onerror = end;
  await Promise.race([
    new Promise<void>(resolve => { socket.onopen = () => resolve(); }),
    closed.then(() => { throw new Error(`Port ${port} refused a DevTools connection`); }),
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`Port ${port} did not answer`)), timeoutMs).unref(); })
  ]);
  return {
    get open() { return open; },
    closed,
    on: listener => { listeners.push(listener); },
    send: (method, params = {}, sessionId, callMs = CALL_MS) => new Promise((ok, fail) => {
      if (!open) { fail(new Error('The DevTools connection is closed')); return; }
      const id = ++next;
      const timer = setTimeout(() => { waiting.delete(id); fail(new Error(`${method} got no answer`)); }, callMs);
      timer.unref();
      waiting.set(id, { ok, fail, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    }),
    close: async () => { if (open) { socket.close(); await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 1000).unref())]); } end(); }
  };
}
