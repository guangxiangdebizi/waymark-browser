import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { KEEP_ALIVE_MS } from '../src/server.js';

// Issue #177. The client's side, with real connections, is in cli/tests/test_sdk.py.

test('#177: the app and the Python SDK agree on how long an idle connection lives, and the app says it in its answers', async () => {
  assert.equal(Number(/^KEEP_ALIVE_SECONDS = ([\d.]+)$/m.exec(readFileSync('cli/src/waymark_browser/sdk.py', 'utf8'))?.[1]) * 1000, KEEP_ALIVE_MS);
  assert.match(readFileSync('src/server.ts', 'utf8'), /listener\(app, ready\) : app\.listen\(.*\), \{ keepAliveTimeout: KEEP_ALIVE_MS \}\)/, 'also for the listener that the desktop app opened earlier');
  assert.ok(KEEP_ALIVE_MS > 30_000, 'longer than an agent thinks between two steps');
  const server = createServer((_req, res) => { res.end('ok'); });
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const answer = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, { headers: { connection: 'keep-alive' } });
    assert.equal(answer.headers.get('keep-alive'), `timeout=${KEEP_ALIVE_MS / 1000}`);
    await answer.text();
  } finally { server.closeAllConnections(); server.close(); }
});
