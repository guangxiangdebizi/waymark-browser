import { gpuFamilyOfRenderer, pageRenderer } from '../../core/gpuFamilies.js';
import type { ReadEcho } from '../network/egress.js';
import type { HostGpu } from '../persona/deviceTemplates.js';

/**
 * Reads of a freshly launched Chromium engine before Waymark's own connection attaches (issue #15): echo pages fetched over its own network stack (proxy flags, PAC, system routes), so the geo probe sees the exact path
 * the profile's sites will see. Plain DevTools over a WebSocket on the about:blank start page; no Runtime domain.
 */
type Send = (method: string, params?: Record<string, unknown>) => Promise<any>;

function withTarget<T>(wsUrl: string, timeoutMs: number, work: (send: Send) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const waiting = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>();
    let next = 0;
    const timer = setTimeout(() => finish(undefined, new Error('echo timed out')), timeoutMs);
    const finish = (value?: T, error?: Error) => { clearTimeout(timer); try { socket.close(); } catch { /* closed */ } if (error) reject(error); else resolve(value as T); };
    const send: Send = (method, params = {}) => new Promise((ok, fail) => { const id = ++next; waiting.set(id, { ok, fail }); socket.send(JSON.stringify({ id, method, params })); });
    socket.onmessage = event => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      const entry = message.id === undefined ? undefined : waiting.get(message.id);
      if (!entry) return;
      waiting.delete(message.id!);
      if (message.error) entry.fail(new Error(message.error.message ?? 'CDP error')); else entry.ok(message.result);
    };
    socket.onerror = () => finish(undefined, new Error('the engine DevTools socket failed'));
    socket.onopen = () => { work(send).then(value => finish(value), error => finish(undefined, error as Error)); };
  });
}

const cards = new Map<string, HostGpu>();

/**
 * The card an engine renders with, as WebGL names it to pages (#144). The engine is asked once per run of Waymark: a
 * card does not change under it, and asking starts the GPU process, which takes a moment and can be slow to answer.
 */
export async function engineHostGpu(engine: string, port: number): Promise<HostGpu | undefined> {
  const card = cards.get(engine) ?? await askHostGpu(port) ?? await askHostGpu(port);
  if (card) cards.set(engine, card);
  return card;
}

async function askHostGpu(port: number, timeoutMs = 4000): Promise<HostGpu | undefined> {
  try {
    const info = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json() as { webSocketDebuggerUrl?: string };
    if (!info.webSocketDebuggerUrl) return undefined;
    const { gpu } = await withTarget(info.webSocketDebuggerUrl, timeoutMs, send => send('SystemInfo.getInfo'));
    return hostGpuOf(gpu?.auxAttributes);
  } catch { return undefined; }
}

/** A HostGpu from the GPU information of Chromium (`glVendor`, `glRenderer`). */
export function hostGpuOf(attributes: { glVendor?: unknown; glRenderer?: unknown } | undefined): HostGpu | undefined {
  const { glVendor, glRenderer } = attributes ?? {};
  if (typeof glRenderer !== 'string' || !glRenderer || typeof glVendor !== 'string') return undefined;
  const renderer = pageRenderer(glRenderer), family = gpuFamilyOfRenderer(renderer);
  return { vendor: glVendor, renderer, ...(family ? { family } : {}) };
}

/** Make the start window no larger than the persona's screen: a window that does not fit its screen is a contradiction (#144). */
export async function fitWindowToScreen(port: number, screen: { width: number; height: number }): Promise<void> {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json() as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const target = list.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) return;
    await withTarget(target.webSocketDebuggerUrl, 2000, async send => {
      const { windowId, bounds } = await send('Browser.getWindowForTarget');
      const width = Math.min(bounds.width, screen.width), height = Math.min(bounds.height, screen.height);
      if (width !== bounds.width || height !== bounds.height) await send('Browser.setWindowBounds', { windowId, bounds: { width, height } });
    });
  } catch { /* the window keeps its size; `doctor fingerprint` reports one that does not fit */ }
}

/** What an expression gives on the start page of a browser, which no site has seen yet. */
export async function askStartPage<T>(port: number, expression: string): Promise<T | undefined> {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json() as Array<{ type: string; webSocketDebuggerUrl?: string }>;
  const target = list.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
  return target?.webSocketDebuggerUrl ? await withTarget(target.webSocketDebuggerUrl, 2000, async send => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value as T) : undefined;
}

/** A ReadEcho over the engine's network: Network.loadNetworkResource on its start page (bounded to 8 KB). */
export function engineEchoReader(port: number, timeoutMs = 4000): ReadEcho {
  return async url => {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json() as Array<{ type: string; webSocketDebuggerUrl?: string }>;
    const target = list.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) return '';
    return await withTarget(target.webSocketDebuggerUrl, timeoutMs, async send => {
      const { frameTree } = await send('Page.getFrameTree');
      const { resource } = await send('Network.loadNetworkResource', { frameId: frameTree.frame.id, url, options: { disableCache: true, includeCredentials: false } });
      if (!resource?.stream) return '';
      try {
        if (!resource.success || resource.httpStatusCode !== 200) return '';
        const chunks: Buffer[] = [];
        let length = 0;
        for (;;) {
          const data = await send('IO.read', { handle: resource.stream, size: 8192 });
          const chunk = Buffer.from(data.data, data.base64Encoded ? 'base64' : 'utf8');
          length += chunk.length;
          if (length > 8192) return '';
          chunks.push(chunk);
          if (data.eof) return Buffer.concat(chunks, length).toString('utf8');
        }
      } finally { await send('IO.close', { handle: resource.stream }).catch(() => undefined); }
    });
  };
}

/** Give a started browser unpacked extensions, before any page opens. Google Chrome takes them this way and no longer from its command line (#120). */
export async function loadUnpacked(port: number, dirs: string[]): Promise<Array<{ dir: string; id?: string; error?: string }>> {
  try {
    const info = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json() as { webSocketDebuggerUrl: string };
    return await withTarget(info.webSocketDebuggerUrl, 15_000, send => Promise.all(dirs.map(dir => send('Extensions.loadUnpacked', { path: dir })
      .then(({ id }) => ({ dir, id: String(id) }), (error: Error) => ({ dir, error: error.message })))));
  } catch (error) { return dirs.map(dir => ({ dir, error: error instanceof Error ? error.message : String(error) })); }
}
