import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { loadConfig } from '../src/config.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import { removeDir } from './fixtures/removeDir.js';

const root = mkdtempSync(join(tmpdir(), 'wm-recovery-'));
const directory = join(root, 'profile');
const site = createServer((_req, res) => {
  res.setHeader('Content-Type', 'text/html');
  // Kept in the site's own storage: cookies are not written where Windows cannot encrypt them (#143).
  res.end('<title>fixture</title><main><span id=s>fresh</span><script>if(localStorage.fixture==="ok")s.textContent="restored"</script>' +
    '<input type=file aria-label="Attach" id=f><button onclick="g.click()">Choose</button><input type=file hidden id=g>' +
    '<p id=out></p><script>document.onchange=e=>out.textContent=e.target.id+":"+e.target.files[0].size</script></main>');
});
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/';
const port = await freeLoopbackPort();
const base = 'http://127.0.0.1:' + port;
const engine = findEngineExecutable('chrome') ? 'chrome' : 'edge';
const file = join(root, 'large.mp4');
writeFileSync(file, '');
truncateSync(file, 67108864);
const configPath = join(root, 'config.json');
const profiles = Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['p' + i, { engine: i ? 'electron' : engine, proxy: 'direct', geo: 'CN' }]));
const config = {
  server: { port }, browser: { userDataDir: directory, headless: true, restoreWorkspace: true, openHomeOnStartup: false },
  profiles, settingsFile: join(root, 'settings.json'), taskDirectory: join(root, 'tasks'),
  network: { checkEgress: false }, audit: { directory: join(root, 'audit'), captureScreenshots: false },
  challenge: { ocrPrewarm: 'off' }, uploads: { allowedRoots: [root] }
};
writeFileSync(configPath, JSON.stringify(config));
writeFileSync(config.settingsFile, JSON.stringify({ uploads: { maxBytes: 536870912 } }));
mkdirSync(directory, { recursive: true });
const tabs = Array.from({ length: 50 }, (_, i) => ({
  id: i + 7, url, title: 'saved', profile: 'p' + i % 10, openedBy: { agent: 'cli', session: 'restart' }
}));
const activePort = join(directory, 'DevToolsActivePort');
writeFileSync(activePort, '65431\n/devtools/browser/stale-uuid\n');
writeFileSync(join(directory, 'waymark-workspace.json'), JSON.stringify({ savedAt: new Date(), nextPageId: 57, activePage: 7, tabs }));
let id = 0;
async function call(name: string, args: unknown) {
  const response = await fetch(base + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-waymark-client': 'cli/fixture', 'x-waymark-session': 'restart' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
  });
  const text = await response.text();
  const reply = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5));
  const body: string = reply.result.content[0].text;
  assert.ok(!reply.result.isError, body);
  return JSON.parse(body.slice(body.indexOf('\n') + 1, body.lastIndexOf('\n[END_UNTRUSTED')));
}
const loaded = loadConfig('desktop', { form: configPath, quiet: true });
const pool = new ExternalEnginePool(loaded, async () => 0);
const seed = await pool.openPage('p0', engine, () => undefined);
await seed.goto(url);
await seed.evaluate('localStorage.fixture = "ok"');
await pool.closeAll();
const started = Date.now();
const child = spawn(process.execPath, [resolve('dist/app/launcher.js')], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', WAYMARK_CONFIG: configPath, WAYMARK_PORT: String(port) },
  stdio: 'inherit', windowsHide: true
});
async function waitFor(route: string) {
  while (Date.now() - started < 45000 && child.exitCode === null) {
    if (await fetch(base + route).then(r => r.ok, () => false)) return Date.now() - started;
    await sleep(30);
  }
  throw new Error('Startup failed: ' + route);
}
try {
  const live = await waitFor('/healthz');
  const firstList = call('tabs', { action: 'list' });
  const ready = await waitFor('/readyz');
  console.log({ live, ready });
  assert.ok(!readFileSync(activePort, 'utf8').includes('65431'));
  const groups = await firstList;
  const list = [...groups.mine, ...groups.otherAgents, ...groups.user];
  assert.equal(list.filter((tab: any) => tab.id >= 7 && tab.id < 57).length, 50);
  assert.equal(list.find((tab: any) => tab.id === 7).engine, engine);
  assert.ok(!existsSync(join(directory, 'profiles', 'p1')));
  await call('tabs', { action: 'active', page: 7 });
  const projection = await fetch(base + '/api/copilot/7/meta').then(r => r.json());
  assert.equal(projection.url, url);
  assert.equal(projection.engine, engine);
  assert.match((await call('read', { page: 7 })).text, /restored/);
  for (const page of [7, 8]) {
    for (const [name, field] of [['Attach', 'f'], ['Choose', 'g']]) {
      const snap = await call('snapshot', { page });
      const ref = Object.entries(snap.refs).find(([, value]: any) => value.name === name)?.[0];
      assert.ok(ref, snap.snapshot);
      const start = Date.now();
      await call('upload', { page, ref, files: [file] });
      const ms = Date.now() - start;
      assert.match((await call('read', { page })).text, new RegExp(field + ':67108864'));
      assert.ok(ms < 2000, name + ': ' + ms + ' ms');
      console.log({ page, name, ms });
    }
  }
  if (process.env.WAYMARK_MIRROR_SHOTS) {
    const browser = await chromium.launch({ executablePath: findEngineExecutable(engine), headless: true });
    try {
      for (const mobile of [false, true]) {
        const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: mobile, hasTouch: mobile });
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.goto(base + '/copilot/7');
        await page.waitForFunction(() => (document.querySelector('#screen') as HTMLImageElement)?.naturalWidth > 0);
        const query = mobile ? '(pointer:coarse) and (hover:none)' : '(pointer:fine) and (hover:hover)';
        assert.ok(await page.evaluate(q => matchMedia(q).matches, query));
        const input = page.locator('#quickText');
        if (mobile) await input.tap(); else await input.click();
        await input.fill('fixture');
        await page.locator('#screen').scrollIntoViewIfNeeded();
        assert.ok(await page.evaluate(() => {
          const controls = [...document.querySelectorAll('.bar input, .bar button, .badge, .url, #screen')].map(el => el.getBoundingClientRect());
          return document.documentElement.scrollWidth <= innerWidth && controls.every((r, i) =>
            r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && r.width > 0 && r.height > 0 &&
            controls.slice(i + 1).every(b => r.right <= b.left || r.left >= b.right || r.top >= b.bottom || r.bottom <= b.top));
        }));
        await page.screenshot({ path: join(process.env.WAYMARK_MIRROR_SHOTS, mobile ? 'mobile.png' : 'desktop.png') });
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally { await browser.close(); }
  }
  const changed = await call('profiles', { action: 'configure', profile: 'p0', geo: 'JP' });
  assert.equal(changed.closed, 1);
  assert.match((await call('read', { page: 8 })).text, /g:67108864/);
  assert.ok(live < 2000, 'cold liveness took ' + live + ' ms');
  console.log('RECOVERY PASS');
} finally {
  if (child.exitCode === null && child.pid) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    else child.kill('SIGTERM');
  }
  site.closeAllConnections();
  site.close();
  removeDir(root);
}
