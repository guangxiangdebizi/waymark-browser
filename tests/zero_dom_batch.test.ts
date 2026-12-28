import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { computeInsights } from '../src/insights/Insights.js';

test('zero-DOM-mutation targeting, AMBIGUOUS_TARGET, expect, targeted download, and micro-action batching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-batch-e2e-'));
  const srv = createServer((req, res) => {
    if (req.url === '/report.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('waymark-targeted-download-ok');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="height:1600px">
      <div id="div-btn" onclick="document.getElementById('status').textContent='Applied'">立即投递</div>
      <button class="pick" onclick="window.__picked='A'">选择</button>
      <button class="pick" onclick="window.__picked='B'">选择</button>
      <a href="/report.txt">下载报告</a>
      <button id="confirm-btn" style="margin-top:400px" onclick="setTimeout(()=>{document.getElementById('status').textContent='Confirmed'},120)">Confirm Action</button>
      <div id="status">Idle</div>
      <script>
        window.__mutations = [];
        const obs = new MutationObserver(list => {
          for (const m of list) {
            if (m.target && m.target.id === 'status') continue;
            window.__mutations.push({ type: m.type, attr: m.attributeName, id: m.target && m.target.id });
          }
        });
        obs.observe(document.documentElement, { attributes: true, childList: true, characterData: true, subtree: true });
      </script>
    </body></html>`);
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
  const config = loadConfig('server', { quiet: true });
  config.browser.headless = true;
  config.browser.userDataDir = join(dir, 'profile');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.browser.ambientMouse.enabled = false;
  config.downloads = { directory: join(dir, 'downloads') };
  const audit = new AuditLog(config.audit.directory);
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  try {
    const opened = await runtime.tabs('new', undefined, url) as { id: number };
    const page = await runtime.getPage(opened.id);
    await page.evaluate(() => { (window as any).__mutations = []; });

    // 1. Click unnamed <div> by text without snapshot or DOM mutation
    const act1 = await runtime.act({ page: opened.id, kind: 'click', text: '立即投递', expect: { text: 'Applied', timeoutMs: 2000 } }) as any;
    assert.equal(act1.ok, true);
    assert.equal(act1.expect.passed, true);

    // 2. Ambiguous target without nth throws AMBIGUOUS_TARGET with candidates
    await assert.rejects(
      () => runtime.act({ page: opened.id, kind: 'click', text: '选择' }),
      (err: any) => err.code === 'AMBIGUOUS_TARGET' && Array.isArray(err.data?.candidates) && err.data.candidates.length === 2
    );
    await runtime.act({ page: opened.id, kind: 'click', text: '选择', nth: 1 });
    assert.equal(await page.evaluate(() => (window as any).__picked), 'B');

    // 3. Targeted download without snapshot ref
    const dl = await runtime.download(opened.id, { text: '下载报告', inline: true });
    assert.equal(dl.status, 'saved');
    assert.equal(Buffer.from(dl.base64!, 'base64').toString('utf8'), 'waymark-targeted-download-ok');

    // 4. Micro-action batch with automatic human jitter and expect assertion
    const batch = await runtime.batch({
      page: opened.id,
      steps: [
        { kind: 'scroll', direction: 'down', amount: 2 },
        { kind: 'hover', selector: '#confirm-btn' },
        { kind: 'wait_jitter', ms: 120 },
        { kind: 'click', selector: '#confirm-btn', expect: { text: 'Confirmed', timeoutMs: 2500 } }
      ]
    });
    assert.equal(batch.ok, true);
    assert.equal(batch.completed, 4);
    assert.equal(batch.tokensSavedEst, 3600);
    assert.equal(batch.steps[3].expect?.passed, true);

    // 5. Verify zero DOM mutations recorded by page MutationObserver
    const mutations = await page.evaluate(() => (window as any).__mutations);
    assert.deepEqual(mutations, []);

    // 6. Insights computes tokensSavedBatch
    const report = computeInsights(audit.all(), { days: 1 });
    assert.equal(report.metric('tokensSavedBatch'), 3600);
  } finally {
    await runtime.close();
    srv.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
});
