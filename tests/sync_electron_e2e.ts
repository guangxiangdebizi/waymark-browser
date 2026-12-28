/**
 * #123 in the desktop app: a profile in a real Chrome beside the Waymark window is sent when its last tab closes, and one
 * in Waymark's own window is refused with the reason. Run it with
 *   WAYMARK_CHROME=... node scripts/test-electron-isolated.mjs tests/sync_electron_e2e.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eventually } from './fixtures/waymarkServer.js';

const base = process.env.WAYMARK_URL!, cloud = mkdtempSync(join(tmpdir(), 'waymark-sync-desktop-'));
const send = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}/api/${path}`, { method, headers: { 'content-type': 'application/json', 'x-waymark-local-settings': 'cli' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=ok; Path=/; Max-Age=86400' }).end('<title>shop</title><script>localStorage.setItem("theme", "dark")</script>'); });
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const address = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`, storage = { settings: { folder: cloud }, passphrase: 'correct horse battery' };
const status = async () => (await send('GET', 'sync?refresh=1')).body.profiles[0];
try {
  for (const [name, engine] of [['own', 'electron'], ['shop', 'chromium']]) {
    assert.equal((await send('POST', 'profiles', { name })).status, 200);
    const set = await send('PATCH', `profiles/${name}`, { engine });
    assert.equal(set.status, 200, JSON.stringify(set.body));
  }
  const refused = await send('POST', 'sync/own/enable', storage);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(refused.body.error, /Waymark's own window/);
  assert.deepEqual(readdirSync(cloud), []);

  const on = await send('POST', 'sync/shop/enable', storage);
  assert.deepEqual([on.status, on.body.state], [200, 'synced'], JSON.stringify(on.body));
  const client = new Client({ name: 'codex', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const tabs = async (args: Record<string, unknown>) => { const { content, isError } = await client.callTool({ name: 'tabs', arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }; assert.ok(!isError, content[0].text); return content[0].text; };
  const id = Number(/"id": ?(\d+)/.exec(await tabs({ action: 'new', url: address, profile: 'shop' }))![1]);
  assert.equal((await status()).state, 'open');
  const began = Date.now();
  await tabs({ action: 'close', page: id });
  await client.close();
  await eventually(async () => (await status()).state === 'synced', 'the version sent', 40_000);
  const { versions } = await status();
  assert.equal(versions.length, 2);
  assert.ok(versions[0].files > versions[1].files, 'with what the site stored');
  console.log(`SYNC DESKTOP E2E PASS: sent ${Date.now() - began} ms after its last tab closed, ${versions[0].files} files, ${versions[0].bytes} bytes`);
} finally { site.closeAllConnections(); site.close(); rmSync(cloud, { recursive: true, force: true }); }
