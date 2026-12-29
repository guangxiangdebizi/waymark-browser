import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { servePages, startElectronApp, until } from './fixtures/electronApp.js';
import { removeDir } from './fixtures/removeDir.js';

// #429: a renderer in the desktop can go away while the person's actual browser tab is still fine.
const engine = process.argv[2] ?? 'chrome';
assert.ok(engine === 'chrome' || engine === 'edge');
const home = mkdtempSync(join(tmpdir(), 'waymark-mirror-'));
const site = await servePages({
  '/form': `<title>Unsaved draft</title><input id="draft">
    <button style="position:fixed;inset:20%" onclick="fetch('/save?draft='+encodeURIComponent(document.querySelector('#draft').value))">Save</button>`,
  '/save': 'Saved'
});
let requests = 0;
const saved: string[] = [];
site.server.on('request', req => {
  const url = new URL(req.url!, site.url);
  if (url.pathname === '/form') requests++;
  if (url.pathname === '/save') saved.push(url.searchParams.get('draft')!);
});
async function exercise(app: Awaited<ReturnType<typeof startElectronApp>>) {
  const url = site.url + '/form';
  const { id: page, engine: actual } = await app.call('tabs', { action: 'new', url });
  assert.equal(actual, engine);
  const mirror = app.base + '/copilot/' + page + '?waymark-mirror=1';
  const tabOf = (shell: Page) => shell.getByRole('tab').filter({ hasText: 'Unsaved draft' });
  const picture = async (view: Page) => {
    await view.waitForFunction(() => (document.getElementById('screen') as HTMLImageElement)?.naturalWidth > 0);
    return view.locator('#screen');
  };
  // A Playwright Page remains marked crashed even after Electron has reloaded its WebContents.
  // Observe the recovered document through a new DevTools connection.
  const [port] = readFileSync(join(app.directory, 'profile', 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
  const first = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  let id: number;
  try {
    const pages = () => first.contexts().flatMap(c => c.pages());
    const tab = tabOf(await until('shell', () => pages().find(p => p.url().includes('agent-shell=1'))));
    await tab.click();
    id = Number(await tab.getAttribute('data-id'));
    await picture(await until('mirror', () => pages().find(p => p.url() === mirror)));
  } finally { await first.close(); }
  const evaluate = async (expression: string) => (await app.call('evaluate', { page, expression })).result;
  const draft = 'document.querySelector("#draft").value';
  await evaluate(draft + ' = "not yet submitted"');
  writeFileSync(join(home, 'crash-mirror'), mirror);
  const file = join(home, 'result.json');
  const gone = await until('mirror renderer loss', () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')));
  assert.equal(gone.id, id, JSON.stringify(gone));
  assert.equal(gone.reason, 'crashed');

  // The old implementation closed the healthy browser page on the next periodic sweep, not at the crash.
  const runs = async () => (await (await fetch(app.base + '/api/health')).json() as { reconciler: { runs: number } }).reconciler.runs;
  const before = await runs();
  await until('two more reconciliation passes', async () => await runs() >= before + 2);
  assert.equal(await evaluate(draft), 'not yet submitted');
  const events = () => app.ledger(e => e.pageId === page && e.action.startsWith('mirror.'));
  await until('local mirror reloaded', async () => (await events()).some(e => e.action === 'mirror.reloaded'));
  const recovery = await events();
  assert.deepEqual(recovery.map(e => e.action), ['mirror.renderer_gone', 'mirror.reloaded']);
  assert.equal(recovery[0].detail?.shellId, id);
  assert.equal(recovery[0].detail?.source, 'electron');
  assert.equal(recovery[0].detail?.reason, gone.reason);
  assert.equal(recovery[0].detail?.exitCode, gone.exitCode);
  const tab = tabOf(await app.shell());
  assert.equal(await tab.getAttribute('data-id'), String(id));
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  const screen = await picture(await app.page(address => address === mirror));
  if (process.env.WAYMARK_E2E_SHOTS) await screen.screenshot({ path: join(process.env.WAYMARK_E2E_SHOTS, engine + '-restored.png') });
  await screen.click();
  // Observe the site, not an agent tool: the operator now holds the tab.
  await until('a click in the recovered view reached the same tab', () => saved.length);
  assert.deepEqual(saved, ['not yet submitted']);
  assert.equal(requests, 1, 'recovery must never replay the original request');
  await tab.locator('button[data-close]').click();
  await until('user close', async () => (await app.ledger(e => e.pageId === page && e.action === 'tabs.closed')).length > 0);
  const closed = await app.ledger(e => e.pageId === page && e.action === 'tabs.closed');
  assert.deepEqual(closed.map(e => e.detail?.by), ['user']);
  assert.equal(await tab.count(), 0);
  console.log('MIRROR RECOVERY PASS', engine);
}

try {
  const settingsFile = join(home, 'settings.json');
  writeFileSync(settingsFile, JSON.stringify({ network: { checkEgress: false } }));
  const app = await startElectronApp({
    main: 'tests/fixtures/mirror-loss-main.mjs', env: { WAYMARK_HOME: home },
    config: { settingsFile, browser: { engine, persona: 'off', hygiene: { reconcileIntervalMs: 1000 } } }
  });
  try { await exercise(app); } finally { await app.stop(); }
} finally {
  site.server.closeAllConnections();
  site.server.close();
  removeDir(home);
}
