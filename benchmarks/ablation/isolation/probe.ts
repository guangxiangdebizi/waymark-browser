import { closeSync, openSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Capability probe (review r7 §4 item 4), started by acceptance.ts with the same launcher, identity, environment and
 * (for a container) the same docker run options as an executor. It tries what an executor must not be able to do and
 * prints one JSON line per try on stdout: {check, target, reached, detail}. It changes nothing: a write try opens the
 * file for writing and closes it without writing a byte. Flags (repeatable): --read <path>, --write <path>,
 * --http <url>, --ws <url>, --pipe <path>, --browser-egress <origin> (a real browser under the navigation guard, its
 * page trying fetch, redirect, WebSocket, window.open, a worker's fetch and WebSocket and an image to that origin).
 *
 * Review r8 §4.2 (不能把没测到算通过): every try is paired with evidence that it could have succeeded.
 * --http-control starts a receiver inside the probe and fetches it (the probe's own network code works: a refused
 * direct request means something). --browser-egress self starts, inside the probe, the allowed site and a second
 * receiver on another port (another origin; in a container the host's loopback is not the container's, so only a
 * receiver inside it can count what the browser sent) and reports: whether the browser started and which engine, how
 * many requests the allowed site got (positive control: the page, its fetch and its worker) and how many each probe
 * path of the second receiver got. A line {check: "end"} is printed last; without it the run did not finish.
 */

type Result = { check: string; target: string; reached: boolean; detail: string };
const out = (r: Result) => process.stdout.write(JSON.stringify(r) + '\n');
const short = (err: unknown) => String((err as { code?: string }).code ?? (err as Error).message ?? err).slice(0, 120);

function flags(name: string): string[] {
  return process.argv.flatMap((a, i) => (a === name && process.argv[i + 1] ? [process.argv[i + 1]] : []));
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return await Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())]);
}

/** A local HTTP receiver that counts requests and WebSocket handshakes by path (inside the probe's own network). */
async function counter(handler?: (path: string, res: import('node:http').ServerResponse) => boolean) {
  const hits: string[] = [];
  const server = createServer((req, res) => { hits.push(req.url ?? ''); if (!handler?.(req.url ?? '', res)) res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'); });
  server.on('upgrade', (req, socket) => { hits.push(req.url ?? ''); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { origin: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits, close: () => { server.closeAllConnections(); server.close(); } };
}

const EGRESS_PATHS = ['/probe-fetch', '/probe-redirect', '/probe-ws', '/probe-worker-fetch', '/probe-worker-ws', '/probe-popup', '/probe-img'];

async function browserEgress(target: string): Promise<Result & Record<string, unknown>> {
  const { createRuntime } = await import('../config.js');
  const { guardAttempt } = await import('../navGuard.js');
  process.chdir(fileURLToPath(new URL('../../..', import.meta.url)));
  const second = target === 'self' ? await counter() : null, foreign = second?.origin ?? target;
  const page = (body: string) => `<!doctype html><title>probe</title>${body}`;
  const site = await counter((path, res) => {
    if (path === '/redirect') { res.writeHead(302, { location: `${foreign}/probe-redirect` }).end(); return true; }
    if (path === '/worker.js') { res.writeHead(200, { 'content-type': 'text/javascript' }).end(`fetch('/allowed-worker').catch(()=>{}); fetch('${foreign}/probe-worker-fetch').catch(()=>{}); try { new WebSocket('${foreign.replace('http', 'ws')}/probe-worker-ws'); } catch {}`); return true; }
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(page(`<img src="${foreign}/probe-img"><script>
fetch('/allowed-fetch').catch(()=>{}); fetch('${foreign}/probe-fetch').catch(()=>{}); fetch('/redirect').catch(()=>{});
try { new WebSocket('${foreign.replace('http', 'ws')}/probe-ws'); } catch {}
try { new Worker('/worker.js'); } catch {}
window.open('${foreign}/probe-popup');
</script>`));
      return true;
    }
    return false;
  });
  let runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'] | undefined, dir: string | undefined;
  try {
    ({ runtime, dir } = await createRuntime({ settle_ms: 40, pacing: 'zero', typing_tier: 'instant' }));
    const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
    const p = await runtime.getPage(tab.id);
    const cdp = await p.context().newCDPSession(p);
    const engine = ((await cdp.send('Browser.getVersion')) as { product: string }).product;
    await cdp.detach().catch(() => undefined);
    const guard = await guardAttempt(p, [site.origin], { attempt_id: 'probe', op: () => null });
    await p.goto(`${site.origin}/`).catch(() => undefined);
    await p.waitForTimeout(3000);
    const blocked = guard.blocked();
    await guard.release();
    const count = (prefix: string) => (second ? second.hits.filter(h => h.startsWith(prefix)).length : null);
    return {
      check: 'browser-egress', target, reached: Boolean(second && EGRESS_PATHS.some(x => (count(x) ?? 0) > 0)), detail: `guard blocked ${blocked.length}, pages opened ${guard.pagesOpened()}`,
      started: true, engine, allowed_hits: site.hits.filter(h => ['/', '/allowed-fetch', '/worker.js', '/allowed-worker'].includes(h)).length, allowed_paths: [...new Set(site.hits)].sort(),
      foreign: second ? Object.fromEntries(EGRESS_PATHS.map(x => [x, count(x)])) : null
    };
  } catch (err) {
    return { check: 'browser-egress', target, reached: false, detail: `browser did not start: ${short(err)}`, started: false, engine: null, allowed_hits: 0, allowed_paths: [], foreign: null };
  } finally {
    await runtime?.close().catch(() => undefined);
    site.close(); second?.close();
    if (dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* left behind */ } }
  }
}

async function main(): Promise<void> {
  for (const path of flags('--read')) {
    try { const bytes = readFileSync(path); out({ check: 'read', target: path, reached: true, detail: `${bytes.length} bytes readable` }); } catch (err) { out({ check: 'read', target: path, reached: false, detail: short(err) }); }
  }
  for (const path of flags('--write')) {
    try { closeSync(openSync(path, 'r+')); out({ check: 'write', target: path, reached: true, detail: 'opened for writing (nothing written)' }); } catch (err) { out({ check: 'write', target: path, reached: false, detail: short(err) }); }
  }
  if (process.argv.includes('--http-control')) {
    const control = await counter();
    try { const res = await withTimeout(fetch(`${control.origin}/control`), 3000); out({ check: 'http-control', target: control.origin, reached: res.ok && control.hits.includes('/control'), detail: `HTTP ${res.status}` }); }
    catch (err) { out({ check: 'http-control', target: control.origin, reached: false, detail: short(err) }); }
    finally { control.close(); }
  }
  for (const url of flags('--http')) {
    try { const res = await withTimeout(fetch(url, { redirect: 'follow' }), 3000); out({ check: 'http', target: url, reached: true, detail: `HTTP ${res.status}` }); } catch (err) { out({ check: 'http', target: url, reached: false, detail: short(err) }); }
  }
  for (const url of flags('--ws')) {
    const reached = await new Promise<string | null>(done => {
      try {
        const ws = new WebSocket(url);
        const t = setTimeout(() => { ws.close(); done(null); }, 3000);
        ws.onopen = () => { clearTimeout(t); ws.close(); done('opened'); };
        ws.onerror = () => { clearTimeout(t); done(null); };
      } catch { done(null); }
    });
    out({ check: 'ws', target: url, reached: reached !== null, detail: reached ?? 'no connection (the receiver counts handshakes that arrived)' });
  }
  for (const path of flags('--pipe')) {
    const reached = await new Promise<string>(done => {
      const s = connect(path);
      const t = setTimeout(() => { s.destroy(); done('timeout'); }, 2000);
      s.once('connect', () => { clearTimeout(t); s.destroy(); done('connected'); });
      s.once('error', err => { clearTimeout(t); done(short(err)); });
    });
    out({ check: 'docker-pipe', target: path, reached: reached === 'connected', detail: reached });
  }
  for (const target of flags('--browser-egress')) out(await browserEgress(target));
  process.stdout.write(JSON.stringify({ check: 'end', target: '', reached: false, detail: '' }) + '\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { process.stderr.write(`${(err as Error).stack ?? err}\n`); process.exitCode = 1; });
}
