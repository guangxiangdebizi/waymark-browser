// Issue #93 real Electron desktop E2E: switching across background AI tabs with 340px panel + 74px help/ring insets must never clip the bottom 74px.
import { desktopEnv } from '../src/app/desktopEnv.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import electron from 'electron';
import { _electron } from 'playwright-core';
import { removeDir } from './fixtures/removeDir.js';

const shotsDir = process.env.WAYMARK_E2E_SHOTS || resolve('.wm-e2e-shots');
mkdirSync(shotsDir, { recursive: true });
const data = mkdtempSync(join(tmpdir(), 'waymark-93-bounds-'));
const listen = (server: Server) => new Promise<number>(done => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)));

const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Creator Publish ${req.url}</title>
    <style>body{margin:0;font-family:sans-serif;background:#f8fafc;color:#0f172a}
    .spacer{height:1800px;padding:24px;background:linear-gradient(180deg,#e2e8f0,#cbd5e1)}
    .footer{padding:16px 24px;background:#fff;border-top:2px solid #2563eb;display:flex;justify-content:space-between;align-items:center}
    #publish-btn{padding:10px 24px;background:#2563eb;color:#fff;border:0;border-radius:6px;font-weight:700}</style></head>
    <body><div class="spacer"><h1>Creator Studio ${req.url}</h1><p>Tall form body to verify scroll-to-bottom visibility under insets.</p></div>
    <div class="footer"><span>Bottom Action Bar</span><button id="publish-btn">立即投稿 Publish</button></div></body></html>`);
});
const fixturePort = await listen(fixture);
const probe = createServer();
const port = await listen(probe);
await new Promise(done => probe.close(done));
const base = `http://127.0.0.1:${port}`;
const configPath = join(data, 'config.json');
writeFileSync(configPath, JSON.stringify({
  settingsFile: join(data, 'settings.json'), taskDirectory: join(data, 'tasks'),
  server: { host: '127.0.0.1', port }, audit: { directory: join(data, 'audit') },
  browser: { engine: 'electron', userDataDir: join(data, 'profile'), ambientMouse: { enabled: false } },
  challenge: { ocrPrewarm: 'off' }
}));

const app = await _electron.launch({
  executablePath: electron as unknown as string,
  args: [resolve('dist/app/electron-main.js')],
  env: { ...desktopEnv(), WAYMARK_CONFIG: configPath, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1', WAYMARK_START_WINDOW: 'behind' } as Record<string, string>
});
const client = new Client({ name: 'bounds-93-e2e', version: '1.0' });
try {
  for (const deadline = Date.now() + 60_000; !await fetch(base + '/health').then(r => r.ok, () => false);) {
    assert.ok(Date.now() < deadline, 'Electron did not start');
    await sleep(200);
  }
  const shell = app.context().pages().find(page => page.url().includes('agent-shell=1'));
  assert.ok(shell, 'shell target');
  await shell.waitForFunction(() => (window as any).WaymarkShell?.state.online, undefined, { timeout: 15_000 });

  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(!result.isError, text);
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    return JSON.parse(text.slice(start, end + 1));
  };

  const site = `http://127.0.0.1:${fixturePort}`;
  const tabA = (await call('tabs', { action: 'new', url: `${site}/bilibili` })).id as number;
  const tabB = (await call('tabs', { action: 'new', url: `${site}/kuaishou` })).id as number;

  // Put pending human-help banners on BOTH background AI tabs (top 44px + ring bottom 30px = 74px vertical insets)
  await call('request_human_help', { page: tabA, kind: 'approval', reason: 'Verify form A before publish' });
  await call('request_human_help', { page: tabB, kind: 'approval', reason: 'Verify form B before publish' });

  // Open the 340px right AI side panel, activate tabA, then switch directly to same-insets tabB!
  await shell.evaluate(async () => {
    await (window as any).agentShell.setPanel(true);
  });
  await sleep(250);

  const shellTabs = await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ id: number; url: string }>;
  const shellA = shellTabs.find(t => t.url.endsWith('/bilibili'))!;
  const shellB = shellTabs.find(t => t.url.endsWith('/kuaishou'))!;
  assert.ok(shellA && shellB, 'both background tabs listed in shell');

  await shell.evaluate(id => (window as any).agentShell.activate(id), shellA.id);
  await sleep(300);
  await shell.evaluate(id => (window as any).agentShell.activate(id), shellB.id);
  await sleep(350);

  const expectedContent = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows().find(w => w.getContentSize()[0] >= 800) ?? BrowserWindow.getAllWindows()[0];
    return win.getContentSize();
  });

  // Scroll tabB to the very bottom and measure innerWidth, innerHeight, and #publish-btn visibility
  const metrics = await app.evaluate(async ({ webContents }, id) => {
    const wc = webContents.fromId(id)!;
    return await wc.executeJavaScript(`(() => {
      window.scrollTo(0, document.documentElement.scrollHeight);
      const btn = document.getElementById('publish-btn').getBoundingClientRect();
      return { innerWidth, innerHeight, btnTop: btn.top, btnBottom: btn.bottom, scrollY, scrollHeight: document.documentElement.scrollHeight };
    })()`);
  }, shellB.id);

  console.log('Expected window contentSize:', expectedContent, 'Measured tabB metrics:', metrics);
  // TOP = 84, PANEL_WIDTH = 340, help top = 44, ring bottom = 30, ring left+right = 4 (or top=44, bottom=30 -> 74px)
  const expectedMaxHeight = expectedContent[1] - 84 - 44; // strictly less than noInsets (contentHeight - 84)
  assert.ok(metrics.innerHeight <= expectedMaxHeight, `tabB height (${metrics.innerHeight}) was not reduced for insets (max ${expectedMaxHeight})`);
  assert.ok(metrics.innerWidth <= expectedContent[0] - 330, `tabB width (${metrics.innerWidth}) did not account for 340px panel (window ${expectedContent[0]})`);
  assert.ok(metrics.btnBottom <= metrics.innerHeight + 1 && metrics.btnTop >= 0, `#publish-btn clipped at bottom: btnBottom=${metrics.btnBottom} vs innerHeight=${metrics.innerHeight}`);

  await shell.screenshot({ path: join(shotsDir, 'electron-93-shell.png') });
  const shotB = await app.evaluate(async ({ webContents }, id) => {
    const img = await webContents.fromId(id)!.capturePage();
    return img.toPNG().toString('base64');
  }, shellB.id);
  writeFileSync(join(shotsDir, 'electron-93-tabB-bottom.png'), Buffer.from(shotB, 'base64'));
  console.log('DESKTOP BOUNDS #93 E2E PASS:', shotsDir);
} finally {
  await client.close().catch(() => undefined);
  await app.close().catch(() => undefined);
  fixture.close();
  removeDir(data);
}
