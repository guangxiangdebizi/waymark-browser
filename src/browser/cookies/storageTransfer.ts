import type { BrowserContext, Page } from 'playwright-core';
import { domainMatches } from '../Cookies.js';

/**
 * `includeStorage` on a DevTools import (#87): many single-page apps keep their token in localStorage, so cookies alone
 * leave them signed out (qcc.com redirects to /weblogin). The source browser is read without running any script in its
 * pages: DOMStorage.getDOMStorageItems for each origin of the requested domains that has an open tab there. The target
 * profile gets the items through a page of that origin that Waymark answers itself, so no request reaches the site.
 * Values are only carried; reports name origins and counts.
 */

export interface StorageItems { origin: string; items: Array<[string, string]> }
export interface StorageSkip { domain: string; reason: string }
export interface StorageReport { origins: Array<{ origin: string; keys: number }>; skipped: StorageSkip[] }

interface CdpTarget { type: string; url: string; webSocketDebuggerUrl?: string }

function originOf(url: string): string | undefined {
  try { const parsed = new URL(url); return /^https?:$/.test(parsed.protocol) ? parsed.origin : undefined; } catch { return undefined; }
}

/** One DevTools call over a fresh socket to a page target. */
function call(wsUrl: string, steps: Array<{ method: string; params?: Record<string, unknown> }>, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const timer = setTimeout(() => { socket.close(); reject(new Error('Timed out reading site storage over DevTools')); }, timeoutMs);
    socket.addEventListener('open', () => steps.forEach((step, i) => socket.send(JSON.stringify({ id: i + 1, ...step }))));
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (message.id !== steps.length) return;
      clearTimeout(timer);
      socket.close();
      if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
    });
    socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`Cannot connect to ${wsUrl}`)); });
  });
}

/** localStorage of each origin of `domains` that has an open tab in the browser behind `endpoint`. */
export async function readCdpLocalStorage(endpoint: string, domains: string[], timeoutMs = 10000): Promise<{ found: StorageItems[]; skipped: StorageSkip[] }> {
  const base = endpoint.replace(/\/+$/, ''), given = new URL(base);
  const response = await fetch(`${base}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`DevTools endpoint answered HTTP ${response.status} to /json/list`);
  const targets = (await response.json() as CdpTarget[]).filter(target => target.type === 'page' && target.webSocketDebuggerUrl && originOf(target.url));
  const found: StorageItems[] = [], skipped: StorageSkip[] = [], seen = new Set<string>();
  for (const domain of domains) {
    const matching = targets.filter(target => domainMatches(new URL(target.url).hostname, [domain]));
    if (!matching.length) { skipped.push({ domain, reason: 'no open tab of this site in the source browser' }); continue; }
    for (const target of matching) {
      const origin = originOf(target.url)!;
      if (seen.has(origin)) continue;
      seen.add(origin);
      const reported = new URL(target.webSocketDebuggerUrl!);
      const ws = `${given.protocol === 'https:' ? 'wss' : 'ws'}://${given.host}${reported.pathname}`;
      const answer = await call(ws, [{ method: 'DOMStorage.enable' }, { method: 'DOMStorage.getDOMStorageItems', params: { storageId: { securityOrigin: origin, isLocalStorage: true } } }], timeoutMs)
        .catch(error => { skipped.push({ domain, reason: `could not read ${origin}: ${error instanceof Error ? error.message : String(error)}` }); return undefined; }) as { entries?: string[][] } | undefined;
      if (answer) found.push({ origin, items: (answer.entries ?? []).filter(entry => entry.length === 2).map(([key, value]) => [key, value] as [string, string]) });
    }
  }
  return { found, skipped };
}

/** Write localStorage items into a profile's context through a page of that origin that never reaches the network. */
export async function writeLocalStorage(context: BrowserContext, stores: StorageItems[], onPage?: (page: Page) => void): Promise<Array<{ origin: string; keys: number }>> {
  const written: Array<{ origin: string; keys: number }> = [];
  for (const { origin, items } of stores) {
    if (!items.length) { written.push({ origin, keys: 0 }); continue; }
    const page = await context.newPage();
    onPage?.(page);
    try {
      await page.route(`${origin}/**`, route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title></title>' }));
      await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
      const keys = await page.evaluate(entries => { for (const [key, value] of entries) localStorage.setItem(key, value); return entries.length; }, items);
      written.push({ origin, keys });
    } finally { await page.close().catch(() => undefined); }
  }
  return written;
}
