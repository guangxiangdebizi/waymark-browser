import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

/** What one script saw, at the moment it looked. */
export interface Look { at: number; who: string; where: string; /** One document or worker. */ doc: string; first: boolean; seen: Record<string, unknown>; /** Of a page or a frame: a worker knows of none. */ screen?: string; header: Record<string, unknown>; leaving: boolean }

/**
 * A site that is never still (#142): its page, a frame of its own, a frame of another origin and a worker each send what
 * they see of the machine every 15 ms, and the page moves to the other origin a few times a second. The time comes from the script,
 * because a request can arrive long after it was made.
 * `wayBack`: it moves once it has loaded. Chrome keeps no way back to a page that left before, and a slow computer needs
 * longer for that than the page stays.
 */
export async function restless(t: TestContext, { wayBack = false } = {}): Promise<{ url: string; looks: Look[]; /** When the page set out for another origin. */ moves: number[]; requests: Array<{ at: number; path: string; header: Record<string, unknown> }> }> {
  const looks: Look[] = [], moves: number[] = [], requests: Array<{ at: number; path: string; header: Record<string, unknown> }> = [];
  const pump = (who: string) => `const look = () => { const zone = Intl.DateTimeFormat().resolvedOptions(); return { zone: zone.timeZone, locale: zone.locale, offset: new Date(1e12).getTimezoneOffset(), languages: navigator.languages.join(), cores: navigator.hardwareConcurrency, agent: navigator.userAgent}; };
let first = true, leaving = false; const doc = Math.random().toString(36).slice(2, 7); self.addEventListener('pagehide', () => { leaving = true; });
const tell = () => { const at = Date.now(), body = JSON.stringify({ at, who: '${who}', first, leaving, where: location.host, doc, seen: look(), ...(typeof screen === 'undefined' ? {} : { screen: [screen.width, screen.height, devicePixelRatio].join() }) }); first = false; fetch('/look', { method: 'POST', body }).catch(() => {}); }; tell(); setInterval(tell, 15);`;
  const server = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url!, 'http://x'), { port } = server.address() as AddressInfo;
    const header = { agent: req.headers['user-agent'], languages: req.headers['accept-language'] };
    const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); res.end(body); };
    if (pathname === '/look') {
      let body = '';
      req.on('data', chunk => { body += chunk; }).on('end', () => { try { looks.push({ ...JSON.parse(body), header }); } catch { /* cut off by a navigation */ } res.end(); });
      return;
    }
    if (pathname === '/moves') { let at = ''; req.on('data', chunk => { at += chunk; }).on('end', () => { moves.push(Number(at)); res.end(); }); return; }
    requests.push({ at: Date.now(), path: pathname, header });
    if (pathname === '/worker.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(pump('worker')); }
    else if (pathname === '/frame') html(`<script>${pump('frame')}</script>`);
    else if (pathname === '/') {
      const step = Number(searchParams.get('step') ?? 0), [here, there] = step % 2 ? ['localhost', '127.0.0.1'] : ['127.0.0.1', 'localhost'];
      html(`<title>Kept</title><script>${pump('page')}</script><iframe src="/frame"></iframe><iframe src="http://${there}:${port}/frame"></iframe><img src="/img?${step}">
<script>new Worker('/worker.js'); const move = () => { navigator.sendBeacon('/moves', String(Date.now())); location.href = 'http://${there}:${port}/?step=${step + 1}'; }, due = Date.now() + ${120 + step % 7 * 60};
${wayBack ? "addEventListener('load', () => setTimeout(move, Math.max(1, due - Date.now())))" : 'setTimeout(move, due - Date.now())'};</script><!-- ${here} -->`);
    } else res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '0.0.0.0', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, looks, moves, requests };
}

/**
 * Whether a page was on its way to the other origin at that moment. Chrome lets go of a document as soon as the next one is
 * ready in another process: from then until it is replaced, the old one sees the machine, handover or not.
 */
export function inTransit({ looks, moves }: { looks: Look[]; moves: number[] }, at: number): boolean {
  const left = Math.max(...moves.filter(move => move <= at));
  return Number.isFinite(left) && !looks.some(look => look.who === 'page' && look.first && look.at > left && look.at < at);
}
