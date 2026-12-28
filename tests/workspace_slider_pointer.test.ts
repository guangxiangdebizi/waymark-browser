import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { WorkspaceStore } from '../src/browser/WorkspaceStore.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { frameVisibility } from '../src/challenge/surface.js';
import type { PageSummary } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const actorA: Actor = { agent: 'agent-a', session: 'sess-a', source: 'declared', transport: 'mcp-http', isolation: 'shared-stateless' };

function makeRuntimeConfig(dir: string) {
  const cfg = { ...loadConfig('server', { quiet: true }) };
  cfg.browser.headless = true;
  cfg.browser.userDataDir = join(dir, 'profile');
  cfg.browser.restoreWorkspace = true;
  cfg.browser.showAgentPointer = false;
  cfg.browser.ambientMouse.enabled = false;
  cfg.browser.settleMs = 40;
  cfg.audit.directory = join(dir, 'audit');
  cfg.audit.captureScreenshots = false;
  cfg.challenge.ocrPrewarm = 'off';
  cfg.profiles = { 'collect-1': { cookies: { anonymous: true } } };
  return cfg;
}

test('lazy workspace restart recovery, nested two-level frame slider (#18), and low-CPU agent pointer overlay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-p1p2-'));
  const hits = new Map<string, number>();
  let innerBase = '';
  const srvMain = createServer((req, res) => {
    const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    hits.set(p, (hits.get(p) ?? 0) + 1);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (p === '/page1') {
      res.end('<!doctype html><html><title>Page One</title><body><button id="btn" style="margin:40px;width:90px;height:36px">Ping</button><script>window.__muts=0;new MutationObserver(l=>{for(const m of l)window.__muts++}).observe(document.documentElement,{childList:true,attributes:true,subtree:true});</script></body></html>');
    } else if (p === '/form') {
      res.end('<!doctype html><html><title>Order Form</title><body><form action="/submit"><button type="submit">Submit Order</button></form></body></html>');
    } else if (p === '/challenge') {
      res.end('<!doctype html><html><body style="margin:0"><iframe src="/outer" width="420" height="360"></iframe></body></html>');
    } else if (p === '/outer') {
      res.end(`<!doctype html><html><head><title>安全验证</title></head><body><p>请拖动下方滑块完成拼图</p><iframe src="${innerBase}/slider-frame" width="360" height="240"></iframe></body></html>`);
    } else if (p === '/volume') {
      res.end('<!doctype html><html><body><label>Volume <input type="range" min="0" max="100" value="40"></label></body></html>');
    } else if (p === '/article') {
      res.end(`<!doctype html><html><head><title>Web Security Blog</title></head><body><p>${'本文探讨如何防范自动化脚本与验证码风控。'.repeat(240)}</p><iframe src="/volume" width="300" height="80"></iframe></body></html>`);
    } else {
      res.end(`<!doctype html><html><title>Title ${p}</title><body><p>Body for ${p}</p></body></html>`);
    }
  });
  const srvInner = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body style="margin:0"><canvas id="bg" width="300" height="170"></canvas><div role="slider" id="thumb" class="tc-slider-thumb" style="width:42px;height:42px;cursor:grab"></div><script>const c=document.getElementById("bg").getContext("2d");c.fillStyle="#89a";c.fillRect(0,0,300,170);</script></body></html>');
  });

  try {
    await new Promise<void>(r => srvMain.listen(0, '127.0.0.1', () => r()));
    await new Promise<void>(r => srvInner.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srvMain.address() as { port: number }).port}`;
    innerBase = `http://localhost:${(srvInner.address() as { port: number }).port}`;

    // Launch 1: test AgentPointerOverlay, nested 2-level frame slider (#18), and open 3 workspace tabs
    const cfg1 = makeRuntimeConfig(dir);
    const caps1 = await createCapabilities(cfg1);
    const r1 = new BrowserRuntime(cfg1, new AuditLog(cfg1.audit.directory), caps1);
    const broker = new ChallengeBroker(r1, cfg1, caps1);
    let tab1Id = 0, tab2Id = 0, tab3Id = 0, visitorTab = 0;
    try {
      tab1Id = ((await r1.tabs('new', undefined, `${base}/page1`)) as { id: number }).id;
      const page1 = await r1.getPage(tab1Id);
      await page1.evaluate(() => { (window as any).__muts = 0; });
      await r1.act({ page: tab1Id, kind: 'click', selector: '#btn' });
      const pos = r1.getAgentPointerState(tab1Id);
      assert.ok(pos && pos.x > 0 && pos.y > 0 && pos.purpose === 'click', JSON.stringify(pos));
      assert.equal(await page1.evaluate(() => (window as any).__muts), 0);

      cfg1.browser.showAgentPointer = true;
      await r1.act({ page: tab1Id, kind: 'hover', selector: '#btn' });
      const dot = await page1.evaluate(() => {
        const el = document.getElementById('waymark-agent-pointer');
        return el ? { transform: el.style.transform, transition: el.style.transition } : null;
      });
      assert.ok(dot && dot.transform.includes('translate3d(') && dot.transition.includes('transform'), JSON.stringify(dot));

      const chTab = ((await r1.tabs('new', undefined, `${base}/challenge`)) as { id: number }).id;
      await (await r1.getPage(chTab)).frameLocator('iframe').frameLocator('iframe').getByRole('slider').waitFor({ state: 'visible', timeout: 10000 });
      const current = await r1.getPage(chTab);
      const rendered = frameVisibility(current.mainFrame());
      for (const frame of current.frames()) assert.equal(await rendered(frame), true, frame.url());
      const job = await broker.onSettled(chTab);
      assert.ok(job && job.kind === 'slider', `expected slider, got ${job?.kind}: ${job?.detail}`);
      await r1.tabs('close', chTab);

      const artTab = ((await r1.tabs('new', undefined, `${base}/article`)) as { id: number }).id;
      await (await r1.getPage(artTab)).frameLocator('iframe').getByRole('slider').waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await broker.onSettled(artTab), null);
      await r1.tabs('close', artTab);

      tab2Id = ((await runAs(actorA, () => r1.tabs('new', undefined, `${base}/page2`))) as { id: number }).id;
      visitorTab = ((await r1.tabs('new', undefined, `${base}/visited`, { profile: 'collect-1' })) as { id: number }).id;
      tab3Id = ((await runAs(actorA, () => r1.tabs('new', undefined, `${base}/form`))) as { id: number }).id;
      const snap = await runAs(actorA, () => r1.snapshot(tab3Id));
      const btnRef = Object.values(snap.refs).find(x => x.name === 'Submit Order')!.ref;
      await runAs(actorA, () => r1.act({ page: tab3Id, kind: 'click', ref: btnRef }));
    } finally {
      await r1.close();
    }

    // Launch 2: verify zero-network lazy restart recovery & submission protection
    hits.clear();
    const cfg2 = makeRuntimeConfig(dir);
    const r2 = new BrowserRuntime(cfg2, new AuditLog(cfg2.audit.directory), await createCapabilities(cfg2));
    try {
      await r2.launch();
      assert.equal(hits.size, 0, 'lazy restore must not fetch restored URLs at startup');
      const listed = await r2.tabs('list') as PageSummary[];
      const t1 = listed.find(t => t.id === tab1Id);
      const t2 = listed.find(t => t.id === tab2Id);
      assert.ok(t1 && t2, `Expected tabs ${tab1Id} & ${tab2Id}, got ${JSON.stringify(listed)}`);
      assert.equal(t1.url, `${base}/page1`);
      assert.equal(t2.url, `${base}/page2`);
      assert.equal(t2.openedBy?.session, 'sess-a');
      assert.equal(listed.some(t => t.id === tab3Id), false);
      assert.equal(listed.some(t => t.id === visitorTab), false, 'a page that a run had open ends with it (#330)');

      const read2 = await runAs(actorA, () => r2.read(tab2Id));
      assert.match(read2.text, /Body for \/page2/);
      assert.equal(hits.get('/page2'), 1);
      assert.equal(hits.get('/page1') ?? 0, 0);
      const notices = r2.takeNotices(actorA);
      assert.ok(notices.some(n => n.type === 'tab_restored' && n.page === tab2Id), JSON.stringify(notices));

      await assert.rejects(
        () => runAs(actorA, () => r2.read(tab3Id)),
        (err: any) => err.code === 'PAGE_CLOSED' && err.data?.closedBy?.kind === 'restart'
      );
      assert.equal(hits.get('/submit') ?? 0, 0);
    } finally {
      await r2.close();
    }

    const cfgOff = makeRuntimeConfig(dir);
    cfgOff.browser.restoreWorkspace = false;
    assert.equal(new WorkspaceStore(cfgOff).isEnabled(cfgOff, false), false);
  } finally {
    srvMain.closeAllConnections?.();
    srvInner.closeAllConnections?.();
    srvMain.close();
    srvInner.close();
    removeDir(dir);
  }
});
