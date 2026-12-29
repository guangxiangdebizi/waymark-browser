import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { devToolsEndpoint } from '../src/app/inprocess.js';
import { listenDuringStartup } from '../src/http/startupListener.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

test('DevTools discovery ignores stale paths even when the old port is live', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-port-'));
  const file = join(dir, 'DevToolsActivePort');
  const port = await freeLoopbackPort();
  const host = '127.0.0.1:' + port;
  let attempts = 0;
  const site = createServer((req, res) => {
    assert.equal(req.url, '/json/version');
    attempts++;
    writeFileSync(file, port + '\r\n/devtools/browser/new\r\n');
    res.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://' + host + '/devtools/browser/new' }));
  });
  t.after(() => { site.close(); removeDir(dir); });
  await new Promise<void>(resolve => site.listen(port, '127.0.0.1', resolve));
  writeFileSync(file, port + '\n/devtools/browser/old');
  assert.equal(await devToolsEndpoint(dir, 4000), 'http://' + host);
  assert.equal(attempts, 2);
});

test('liveness precedes readiness without losing the first request or trusting an unexpected Host', async t => {
  const port = await freeLoopbackPort();
  const base = 'http://127.0.0.1:' + port;
  const attach = listenDuringStartup({ host: '127.0.0.1', port }, error => { throw error; });
  let ready = false;
  try {
    assert.equal((await fetch(base + '/healthz')).status, 200);
    assert.equal((await fetch(base + '/readyz')).status, 503);
    const request = fetch(base + '/api/status');
    // The address that the README and the console register has a query.
    const agent = fetch(base + '/mcp?profile=extended', { method: 'POST', body: '{}' });
    assert.equal((await fetch(base + '/health')).status, 503);
    const server = attach((_, res) => res.end('ready'), () => { ready = true; });
    t.after(() => { server.closeAllConnections(); server.close(); });
    assert.equal(await (await request).text(), 'ready');
    assert.equal(await (await agent).text(), 'ready', 'an agent that connects during the start is not turned away');
    assert.ok(ready);
  } finally {
    if (!ready) attach((_, res) => res.end(), () => {}).close();
  }
});
