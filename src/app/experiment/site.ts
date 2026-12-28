import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { judge, type Verdict, type Visit } from './detector.js';
import { USUAL_RULES, type Rules } from './matrix.js';
import { PROBE_PAGE, RECORD_PAGE, WALL_PAGE } from './probePage.js';

export interface Received extends Visit { value: string; at: number; verdict: Verdict; statuses: Record<string, number> }

/** The test site: on this computer only, with a detector whose rules are ours. */
export async function probeSite(detector: Rules = USUAL_RULES) {
  const visits = new Map<string, Received>(), statuses = new Map<string, Record<string, number>>(), headers = new Map<string, Record<string, string>>();
  let recorded: ((recordings: unknown) => void) | undefined;
  const server = createServer((req, res) => {
    void bodyOf(req).then(body => {
      const url = new URL(req.url ?? '/', 'http://site'), run = url.searchParams.get('run') ?? '';
      const send = (status: number, type: string, content: string) => {
        const count = statuses.get(run) ?? {};
        count[status] = (count[status] ?? 0) + 1;
        statuses.set(run, count);
        // Chrome gives the detailed client hints only to who asks.
        res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'accept-ch': 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version' });
        res.end(content);
      };
      if (url.pathname === '/probe') { headers.set(run, req.headers as Record<string, string>); send(200, 'text/html', PROBE_PAGE); return; }
      if (url.pathname === '/wall') { send(200, 'text/html', WALL_PAGE); return; }
      if (url.pathname === '/record') { send(200, 'text/html', RECORD_PAGE); return; }
      if (url.pathname === '/recorded' && req.method === 'POST') { recorded?.(JSON.parse(body)); send(200, 'application/json', '{}'); return; }
      if (url.pathname === '/verify' && req.method === 'POST') {
        const sent = JSON.parse(body) as Omit<Received, 'headers' | 'verdict' | 'statuses'>, visit = { ...sent, headers: headers.get(run) ?? req.headers as Record<string, string> }, verdict = judge(visit, detector);
        send(verdict.status, 'application/json', JSON.stringify(verdict.status === 200 ? { ok: true, challenge: verdict.challenge } : { error: { code: 'device_not_trusted', signs: verdict.signs.length } }));
        visits.set(run, { ...visit, verdict, statuses: statuses.get(run)! });
        return;
      }
      send(404, 'text/plain', 'Not here');
    }).catch(() => { res.writeHead(400); res.end(); });
  });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    visit: (run: string) => visits.get(run),
    recording: () => new Promise<unknown>(done => { recorded = done; }),
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); })
  };
}

const BODY_MAX = 4 * 1024 * 1024;
async function bodyOf(req: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) { size += part.length; if (size > BODY_MAX) throw new Error('too large'); parts.push(part); }
  return Buffer.concat(parts).toString('utf8');
}
