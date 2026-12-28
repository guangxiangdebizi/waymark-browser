import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import electron from 'electron';
import { _electron } from 'playwright-core';
import { desktopEnv } from '../src/app/desktopEnv.js';

const root = mkdtempSync(join(tmpdir(), 'wm-preview-'));
const config = join(root, 'config.json'), report = join(root, 'layout report.html');
const probe = createServer();
await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = (probe.address() as { port: number }).port;
await new Promise(done => probe.close(done));
const base = 'http://127.0.0.1:' + port;
writeFileSync(report, '<!doctype html><title>Preview</title><article style="height:3000px;background:linear-gradient(red,blue)">Local preview fixture</article>');
writeFileSync(config, JSON.stringify({
  settingsFile: join(root, 'settings.json'), taskDirectory: join(root, 'tasks'), server: { host: '127.0.0.1', port },
  browser: { userDataDir: join(root, 'profile'), ambientMouse: { enabled: false } }, audit: { directory: join(root, 'audit') },
  network: { checkEgress: false }, challenge: { ocrPrewarm: 'off' }
}));
const app = await _electron.launch({ executablePath: electron as unknown as string, args: [resolve('dist/app/electron-main.js')],
  env: { ...desktopEnv(), WAYMARK_HOME: root, WAYMARK_CONFIG: config, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1' } as Record<string, string> });
const client = new Client({ name: 'desktop-preview', version: '1.0' });
try {
  const until = Date.now() + 60_000;
  while (!await fetch(base + '/health').then(r => r.ok, () => false)) { assert.ok(Date.now() < until); await sleep(200); }
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(!result.isError, text);
    return JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_UNTRUSTED')));
  };
  const url = pathToFileURL(report).href;
  await assert.rejects(call('windows', { action: 'create', url }), /allowLocalFile/);
  const { window, page } = await call('windows', { action: 'create', url, allowLocalFile: true });
  assert.match((await call('read', { page })).text, /Local preview fixture/);
  await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.minimize(); });
  const minimized = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every(w => w.isMinimized()));
  for (let i = 0; i < 50 && !await minimized(); i++) await sleep(100);
  assert.ok(await minimized(), 'desktop windows must be minimized');
  const view = await call('screenshot', { page });
  const full = await call('screenshot', { page, fullPage: true });
  assert.ok(view.width > 100 && view.height > 100);
  assert.ok(full.height > view.height && full.height >= 3000);
  assert.ok(await minimized(), 'capture must not restore windows');
  await call('windows', { action: 'close', windowId: window.id });
  console.log('DESKTOP PREVIEW PASS', view.width, view.height, full.width, full.height);
} finally {
  await client.close().catch(() => undefined);
  await app.close().catch(() => undefined);
}
