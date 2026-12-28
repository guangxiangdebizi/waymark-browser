import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

/** The page notes every attribute anyone but its own scripts writes. */
const PAGE = `<!doctype html><title>choices</title><body>
  <p><label for="plan">Plan</label> <select id="plan"><option value="f">Free</option><option value="p">Pro</option><option value="t">Team</option></select></p>
  <p><label id="wrapping">Region <select id="region"><option>North</option><option>South</option></select></label></p>
  <p><input id="city" role="combobox" aria-label="City" aria-expanded="false" autocomplete="off"></p>
  <ul id="cities" role="listbox" hidden><li role="option">Lyon</li><li role="option">Paris</li><li role="option">Porto</li></ul>
  <p><button id="size" type="button" aria-haspopup="listbox" aria-expanded="false"><span>Size</span></button></p>
  <div id="sizes" role="listbox" hidden style="height:60px;overflow:auto"><div style="height:200px"></div><div role="option">Small</div><div role="option">Large</div></div>
  <script>
    window.picked = {}; window.foreign = [];
    new MutationObserver(list => { for (const m of list) if (!['aria-expanded', 'hidden'].includes(m.attributeName)) foreign.push(m.attributeName); })
      .observe(document, { subtree: true, attributes: true });
    for (const id of ['plan', 'region']) document.getElementById(id).onchange = e => { picked[id] = e.target.selectedOptions[0].text; };
    for (const [button, list] of [['city', 'cities'], ['size', 'sizes']]) {
      const b = document.getElementById(button), l = document.getElementById(list);
      b.onclick = () => { l.hidden = !l.hidden; b.setAttribute('aria-expanded', String(!l.hidden)); };
      l.onclick = e => { const o = e.target.closest('[role=option]'); if (!o) return; picked[button] = o.textContent; l.hidden = true; b.setAttribute('aria-expanded', 'false'); };
    }
  </script></body>`;

let dir: string, server: Server, site: string, runtime: BrowserRuntime, page: Page, id: number;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'wm-152-'));
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/framed' ? '<!doctype html><title>framed</title><p style="height:120px">above</p><iframe src="/" width="600" height="400"></iframe>' : PAGE);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  site = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20 });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
  id = (await runtime.tabs('new', undefined, site) as { id: number }).id;
  page = await runtime.getPage(id);
});

after(async () => {
  await runtime.close();
  server.closeAllConnections();
  server.close();
  try { removeDir(dir); } catch { /* files may still be held */ }
});

const act = (input: Record<string, unknown>) => runtime.act({ page: id, kind: 'select', ...input } as Parameters<BrowserRuntime['act']>[0]);
const seen = () => page.evaluate('({ picked, foreign })') as Promise<{ picked: Record<string, string>; foreign: string[] }>;

const CONTROLS = [
  { what: 'native <select>', id: 'plan', name: 'Plan', role: 'combobox', value: 'Pro' },
  { what: 'ARIA combobox', id: 'city', name: 'City', role: 'combobox', value: 'Paris' },
  { what: 'custom dropdown', id: 'size', name: 'Size', role: 'button', value: 'Large' }
];
for (const control of CONTROLS) for (const by of ['ref', 'selector', 'text', 'find'] as const) {
  test(`#152: select on a ${control.what} by ${by}`, async () => {
    await page.goto(site);
    let target: Record<string, unknown> = { selector: `#${control.id}` };
    if (by === 'text') target = { text: control.name };
    if (by === 'find') target = { find: { role: control.role, name: control.name } };
    if (by === 'ref') {
      const snap = await runtime.snapshot(id) as { refs: Record<string, { name: string }> };
      target = { ref: Object.entries(snap.refs).find(([, info]) => info.name.startsWith(control.name))![0] };
    }
    await act({ ...target, value: control.value });
    const { picked, foreign } = await seen();
    assert.deepEqual(picked, { [control.id]: control.value });
    if (by !== 'ref') assert.deepEqual(foreign, [], 'direct targeting writes no attribute');
  });
}

test('#152: a label stands for its select, a missing option is named, and an ambiguous query stays one', async () => {
  await page.goto(site);
  await act({ selector: '#wrapping', value: 'South' });
  assert.deepEqual((await seen()).picked, { region: 'South' });
  await assert.rejects(act({ selector: '#plan', value: 'Gold' }), /No option "Gold".*Free \| Pro \| Team/);
  await assert.rejects(act({ selector: 'select', value: 'Pro' }), (error: { code?: string }) => error.code === 'AMBIGUOUS_TARGET');
  await act({ selector: 'select', nth: 0, value: 'Team' });
  assert.deepEqual(await seen(), { picked: { region: 'South', plan: 'Team' }, foreign: [] });
});

test('#152: a native select inside a frame is selected by query', async () => {
  await page.goto(`${site}framed`);
  await page.frames()[1].waitForSelector('#plan');
  await act({ selector: '#plan', frame: 1, value: 'Pro' });
  assert.equal(await page.frames()[1].evaluate('picked.plan'), 'Pro');
});
