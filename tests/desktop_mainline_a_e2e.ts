// Mainline A (v0.27.0) real Electron desktop + real Chrome default engine unified E2E (#90, #92, #97, #98).
import { desktopEnv } from '../src/app/desktopEnv.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
const data = mkdtempSync(join(tmpdir(), 'waymark-mainline-a-'));
const listen = (server: Server) => new Promise<number>(done => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)));

const fixture = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  const who = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('who') || 'guest';
  if ((req.url || '').startsWith('/set')) {
    res.setHeader('set-cookie', `wm_user=${encodeURIComponent(who)}; Path=/`);
  }
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Waymark Mainline A (${who})</title>
    <style>body{font-family:sans-serif;padding:32px;background:#f8fafc;color:#0f172a}
    input{padding:10px 14px;font-size:16px;width:360px;border:1px solid #cbd5e1;border-radius:8px}</style></head>
    <body><h1>Chrome Default Engine Check (${who})</h1>
    <p id="cookie-box"></p>
    <label for="note">Input Box</label><br><input id="note" placeholder="Type here..." />
    <script>document.getElementById('cookie-box').textContent = document.cookie || 'NO_COOKIE';</script></body></html>`);
});
const fixturePort = await listen(fixture);
const probe = createServer();
const port = await listen(probe);
await new Promise(done => probe.close(done));
const base = `http://127.0.0.1:${port}`;
const configPath = join(data, 'config.json');
const auditDir = join(data, 'audit');
// Intentionally omit browser.engine so we verify the true out-of-the-box desktop default!
writeFileSync(configPath, JSON.stringify({
  settingsFile: join(data, 'data', 'electron-settings.json'),
  taskDirectory: join(data, 'tasks'),
  server: { host: '127.0.0.1', port },
  audit: { directory: auditDir },
  browser: { userDataDir: join(data, 'profile') },
  profiles: {
    'ops-a': { label: '运营号 A', color: '#2b8a3e' }
  },
  challenge: { ocrPrewarm: 'off' }
}));

const app = await _electron.launch({
  executablePath: electron as unknown as string,
  args: [resolve('dist/app/electron-main.js')],
  env: { ...desktopEnv(), WAYMARK_CONFIG: configPath, WAYMARK_PORT: String(port), WAYMARK_INPROCESS: '1', WAYMARK_START_WINDOW: 'behind' } as Record<string, string>
});
const client = new Client({ name: 'mainline-a-e2e', version: '1.0' });

try {
  for (const deadline = Date.now() + 60_000; !await fetch(base + '/health').then(r => r.ok, () => false);) {
    assert.ok(Date.now() < deadline, 'Electron desktop did not start');
    await sleep(200);
  }
  const shell = app.context().pages().find(page => page.url().includes('agent-shell=1'));
  assert.ok(shell, 'Electron shell target found');
  await shell.waitForFunction(() => (window as any).WaymarkShell?.state.online, undefined, { timeout: 20_000 });
  await sleep(600);

  // 1. Verify fresh install startup did NOT cold-launch external Chrome and /home rendered natively without deadlock
  const settingsRes = await fetch(base + '/api/settings').then(r => r.json()) as any;
  const defProfile = settingsRes.profiles.find((p: any) => p.name === 'default');
  assert.ok(defProfile, 'default profile listed in /api/settings');
  assert.equal(defProfile.effectiveEngine, 'chrome', `Expected default effectiveEngine=chrome, got ${JSON.stringify(defProfile)}`);
  assert.equal(existsSync(join(data, 'profile', 'engine-chrome')), false, 'Startup /home must not cold-launch external Chrome (engine-chrome dir must not exist yet)');
  const tabsBefore = await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ url: string }>;
  console.log('STARTUP_SHELL_TABS:', JSON.stringify(tabsBefore));
  assert.ok(tabsBefore.some(t => t.url.includes('/home') && !t.url.includes('/copilot/')), 'Startup /home must render natively in Electron, not /copilot mirror');

  // 2. Click top-bar #new-tab-profiles dropdown and verify menu renders above WebContentsView
  await shell.click('#new-tab-profiles');
  await shell.waitForSelector('#menu-pop button[role="menuitem"]', { state: 'visible', timeout: 5000 });
  await sleep(250);
  const menuAudit = await shell.evaluate(() => {
    const pop = document.querySelector('#menu-pop') as HTMLElement;
    const pr = pop.getBoundingClientRect();
    const items = [...pop.querySelectorAll('button[role="menuitem"]')].map(el => ({
      text: (el.textContent || '').trim(),
      rect: el.getBoundingClientRect()
    }));
    return {
      popRect: { x: pr.x, y: pr.y, w: pr.width, h: pr.height },
      vw: window.innerWidth,
      vh: window.innerHeight,
      items: items.map(i => ({ text: i.text, w: i.rect.width, h: i.rect.height, right: i.rect.right, bottom: i.rect.bottom }))
    };
  });
  console.log('PLUS_MENU_AUDIT:', JSON.stringify(menuAudit));
  assert.ok(menuAudit.items.length >= 3, 'Profile menu lists default, ops-a, and manage');
  assert.ok(menuAudit.items.some(i => i.text.includes('运营号 A') || i.text.includes('ops-a')), 'ops-a shown in profile menu');
  assert.ok(menuAudit.items.some(i => /Chrome/i.test(i.text)), 'Chrome engine badge shown in profile menu');
  assert.ok(menuAudit.popRect.right ? true : menuAudit.popRect.x + menuAudit.popRect.w <= menuAudit.vw + 1, 'menu within viewport width');
  await shell.screenshot({ path: join(shotsDir, 'electron-92-plus-menu.png') });
  await shell.keyboard.press('Escape');
  await sleep(200);

  // 3. Connect MCP & open business tab on default profile with ZERO engine overrides -> must run real Chrome
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0].text;
    assert.ok(!result.isError, `${name} failed: ${text}`);
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    return JSON.parse(text.slice(start, end + 1));
  };

  const site = `http://127.0.0.1:${fixturePort}`;
  const tabDef = await call('tabs', { action: 'new', url: `${site}/set?who=alice` });
  console.log('TAB_DEFAULT:', JSON.stringify(tabDef));
  assert.equal(tabDef.engine, 'chrome', `Expected real chrome on default profile, got ${tabDef.engine}`);

  // Fill input using human-like default providers
  await call('act', { page: tabDef.id, kind: 'fill', target: { selector: '#note' }, value: 'Waymark Chrome Default' });
  const evalDef = await call('evaluate', { page: tabDef.id, expression: `({ val: document.querySelector('#note').value, cookie: document.cookie })` });
  assert.equal(evalDef.result.val, 'Waymark Chrome Default');
  assert.match(evalDef.result.cookie, /wm_user=alice/);

  // 4. Open second profile ops-a in real Chrome and verify strict cookie isolation
  const tabOps = await call('tabs', { action: 'new', url: `${site}/set?who=bob`, profile: 'ops-a' });
  console.log('TAB_OPSA:', JSON.stringify(tabOps));
  assert.equal(tabOps.engine, 'chrome', `Expected real chrome on ops-a, got ${tabOps.engine}`);
  const evalOps = await call('evaluate', { page: tabOps.id, expression: `document.cookie` });
  const evalDefAgain = await call('evaluate', { page: tabDef.id, expression: `document.cookie` });
  assert.match(evalOps.result, /wm_user=bob/);
  assert.doesNotMatch(evalOps.result, /alice/);
  assert.match(evalDefAgain.result, /wm_user=alice/);
  assert.doesNotMatch(evalDefAgain.result, /bob/);

  // 5. Verify audit ledger recorded human keyboard/pointer providers on default Chrome page
  const auditFiles = readdirSync(auditDir).filter(f => f.endsWith('.jsonl'));
  const auditRaw = auditFiles.map(f => readFileSync(join(auditDir, f), 'utf8')).join('\n');
  assert.match(auditRaw, /action\.keyboard\.human/, 'audit ledger must record action.keyboard.human on default Chrome');
  assert.match(auditRaw, /action\.pointer\.bezier/, 'audit ledger must record action.pointer.bezier on default Chrome');

  // 6. Run live-browser fingerprint & stealth probe (#98 + #97) on live default Chrome profile!
  const fpRes = await fetch(`${base}/api/doctor/fingerprint?profile=default`).then(r => r.json()) as any;
  console.log('LIVE_FP_PROBE:', JSON.stringify({ engine: fpRes.engine, mode: fpRes.mode, summary: fpRes.summary, notVerified: fpRes.notVerified }));
  assert.equal(fpRes.mode, 'live-browser-probe');
  assert.equal(fpRes.engine, 'chrome');
  assert.equal(fpRes.summary.fail, 0, `Live fingerprint probe had failures: ${JSON.stringify(fpRes.checks.filter((c: any) => c.status === 'fail'))}`);
  const byId = Object.fromEntries((fpRes.checks as any[]).map(c => [c.id, c.status]));
  for (const id of ['webdriver', 'no_wm_globals', 'canvas_idempotence', 'rect_agreement', 'no_prepare_stack_trace', 'worker_parity']) {
    assert.equal(byId[id], 'pass', `Expected check ${id} to pass, got ${byId[id]}`);
  }
  assert.ok(Array.isArray(fpRes.notVerified) && fpRes.notVerified.length >= 1, 'Explicit notVerified list present');

  await sleep(300);
  const shellTabsNow = await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ id: number; pageId?: number; url: string }>;
  console.log('SHELL_TABS_AFTER_CHROME:', JSON.stringify(shellTabsNow));
  const mirrorTab = shellTabsNow.find(t => t.pageId === tabDef.id) || shellTabsNow[shellTabsNow.length - 1];
  if (mirrorTab) {
    await shell.evaluate(id => (window as any).agentShell.activate(id), mirrorTab.id);
    await sleep(800);
  }
  await shell.screenshot({ path: join(shotsDir, 'electron-90-chrome-shell.png') });
  console.log('DESKTOP_MAINLINE_A_E2E_PASS');
} finally {
  await client.close().catch(() => undefined);
  await app.close().catch(() => undefined);
  await new Promise(done => fixture.close(done));
  for (let i = 0; i < 6; i++) {
    try { removeDir(data); break; }
    catch { await sleep(300); }
  }
}
