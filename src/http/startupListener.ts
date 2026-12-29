import { createServer, type RequestListener } from 'node:http';
import type { AppConfig } from '../types.js';

export function listenDuringStartup({ host, port }: AppConfig['server'], fail: (error: Error) => void, listening?: () => void) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('Waymark HTTP must bind to loopback.');
  const expected = (host === '::1' ? '[::1]' : host) + ':' + port;
  const startedAt = new Date().toISOString();
  const waiting = new Set<(handler: RequestListener) => void>();
  const startup: RequestListener = (req, res) => {
    const live = req.method === 'GET' && req.url === '/healthz';
    const allowed = req.headers.host === expected || (live && req.headers.host === 'localhost:' + port);
    // The shell can ask for its initial state before its did-finish-load starts the runtime. An agent's address may name a tool profile.
    if (allowed && waiting.size < 64 && ((req.method === 'GET' && req.url?.startsWith('/api/')) || req.url?.split('?', 1)[0] === '/mcp')) {
      const deliver = (handler: RequestListener) => { if (!res.destroyed) handler(req, res); };
      waiting.add(deliver);
      const timer = setTimeout(() => {
        if (waiting.delete(deliver)) res.writeHead(503).end();
      }, 30_000);
      res.once('close', () => { clearTimeout(timer); waiting.delete(deliver); });
      return;
    }
    res.writeHead(!allowed ? 403 : live ? 200 : 503, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '1'
    });
    res.end(JSON.stringify(allowed ? { ok: live, state: 'starting', pid: process.pid, uptimeSec: process.uptime(), lastTransitionAt: startedAt } : { ok: false }));
  };
  const server = createServer(startup);
  server.once('error', fail);
  if (listening) server.once('listening', listening);
  server.listen(port, host);
  return (handler: RequestListener, ready: () => void) => {
    server.off('request', startup);
    server.on('request', handler);
    for (const deliver of waiting) deliver(handler);
    waiting.clear();
    if (server.listening) queueMicrotask(ready);
    else server.once('listening', ready);
    return server;
  };
}

export type StartupListener = ReturnType<typeof listenDuringStartup>;
