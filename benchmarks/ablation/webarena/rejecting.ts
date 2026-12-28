import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Site } from './rawManifest.js';

/**
 * A refusing endpoint for a WebArena site that is not deployed (review r6 §6.3 W2: SHOPPING, GITLAB, ... point to
 * distinct local refusing endpoints held by the pool; a hit is a missing_dependency, never a request to a public host).
 * Every request gets 503 with `x-wm-missing-site`; the endpoint keeps method, path and time of each hit (no headers,
 * no body), so a task that reaches a site it was not given is visible in the evidence instead of silently failing.
 */

export interface RejectedHit { site: Site; method: string; path: string; at: string }

export interface RejectingEndpoint {
  readonly site: Site;
  readonly origin: string;
  hits(): RejectedHit[];
  close(): Promise<void>;
}

export async function startRejectingEndpoint(site: Site): Promise<RejectingEndpoint> {
  const hits: RejectedHit[] = [];
  const server: Server = createServer((req, res) => {
    hits.push({ site, method: req.method ?? '', path: (req.url ?? '').split('?')[0], at: new Date().toISOString() });
    req.resume();
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'x-wm-missing-site': site, connection: 'close' });
    res.end(`missing_dependency: WebArena site ${site} is not deployed for this lease\n`);
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const { port } = server.address() as AddressInfo;
  return {
    site, origin: `http://127.0.0.1:${port}`,
    hits: () => hits.map(h => ({ ...h })),
    close: () => new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); })
  };
}
