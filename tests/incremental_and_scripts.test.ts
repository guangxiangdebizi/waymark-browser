import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { computeInsights } from '../src/insights/Insights.js';

const actorA: Actor = { agent: 'agent-a', session: 'sess-a', source: 'header', isolation: 'shared' };
const actorB: Actor = { agent: 'agent-b', session: 'sess-b', source: 'header', isolation: 'shared' };
const actorC: Actor = { agent: 'agent-c', session: 'sess-c', source: 'header', isolation: 'shared' };

test('incremental snapshot {since}, conditional read {ifNoneMatch}, and declarative script distillation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-inc-scripts-'));
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <h1>Order Portal</h1>
      <p>Summary inventory count stays visible here for conditional read verification.</p>
      <label><input id="agree" type="checkbox"> Agree Terms</label>
      <button id="save-btn" onclick="document.getElementById('out').textContent='Saved OK'">Submit Order</button>
      <button id="extra-a" type="button">Filter Alpha</button>
      <button id="extra-b" type="button">Filter Beta</button>
      <div id="out">Waiting</div>
      <script>
        window.__mutations = [];
        const obs = new MutationObserver(list => {
          for (const m of list) {
            if (m.attributeName === 'data-agent-ref') window.__mutations.push(m.attributeName);
          }
        });
        obs.observe(document.documentElement, { attributes: true, subtree: true });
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
  const audit = new AuditLog(config.audit.directory);
  const runtime = new BrowserRuntime(config, audit, await createCapabilities(config));
  try {
    const tab = await runAs(actorA, () => runtime.tabs('new', undefined, url)) as { id: number };
    const page = await runtime.getPage(tab.id);

    // 1. Session-scoped snapshot {since: "last"}
    const s1 = await runAs(actorA, () => runtime.snapshot(tab.id));
    assert.ok(s1.text.includes('Submit Order'));
    const s2 = await runAs(actorA, () => runtime.snapshot(tab.id, { since: 'last' }));
    assert.equal(s2.unchanged, true);
    assert.equal(s2.text, '');
    assert.equal(s2.basisSnapshotId, s1.id);

    // Separate session has its own baseline -> gets full snapshot, not unchanged
    const sb = await runAs(actorB, () => runtime.snapshot(tab.id, { since: 'last' }));
    assert.equal(sb.unchanged, false);
    assert.ok(sb.text.includes('Submit Order'));

    // Mutate one checkbox -> session A delta shows single changed line
    await page.click('#agree');
    const s3 = await runAs(actorA, () => runtime.snapshot(tab.id, { since: 'last' }));
    assert.equal(s3.unchanged, false);
    assert.ok((s3.changed?.length ?? 0) >= 1);
    assert.ok(s3.text.length < s1.text.length);

    // 2. Conditional read {ifNoneMatch}
    const r1 = await runAs(actorA, () => runtime.read(tab.id));
    assert.match(r1.hash, /^[0-9a-f]{12}$/);
    assert.equal(r1.unchanged, false);
    const r2 = await runAs(actorA, () => runtime.read(tab.id, undefined, 'text', { ifNoneMatch: r1.hash }));
    assert.equal(r2.unchanged, true);
    assert.equal(r2.text, '');
    const r3 = await runAs(actorA, () => runtime.read(tab.id, undefined, 'text', { ifNoneMatch: 'last' }));
    assert.equal(r3.unchanged, true);
    const rb = await runAs(actorB, () => runtime.read(tab.id, undefined, 'text', { ifNoneMatch: 'last' }));
    assert.equal(rb.unchanged, false);
    assert.ok(rb.text.includes('Summary inventory'));

    // 3. Trajectory-to-Script distillation converts ref -> zero-DOM find and replays cleanly
    const scSnap = await runAs(actorC, () => runtime.snapshot(tab.id));
    const submitRef = Object.values(scSnap.refs).find(r => r.name === 'Submit Order')?.ref;
    assert.ok(submitRef, 'Submit Order ref missing');
    await runAs(actorC, () => runtime.act({ page: tab.id, kind: 'click', ref: submitRef }));

    const distilled = await runtime.manageScripts({ action: 'synthesize', session: actorC.session, name: 'submit_flow' }) as any;
    assert.equal(distilled.saved?.name, 'submit_flow');
    const clickStep = distilled.steps.find((s: any) => s.kind === 'click');
    assert.ok(clickStep?.find && clickStep.find.role === 'button' && clickStep.find.name === 'Submit Order', JSON.stringify(clickStep));

    await page.evaluate(() => {
      document.getElementById('out')!.textContent = 'Reset';
      (window as any).__mutations = [];
    });
    const replay = await runtime.manageScripts({ action: 'run', name: 'submit_flow', page: tab.id }) as any;
    assert.equal(replay.ok, true);
    assert.equal(await page.textContent('#out'), 'Saved OK');
    assert.deepEqual(await page.evaluate(() => (window as any).__mutations), []);

    const insights = computeInsights(audit.all(), { days: 1 });
    assert.ok(insights.metric('tokensSavedDiffs') > 0);
  } finally {
    await runtime.close();
    srv.close();
    // Chromium can release the Windows profile lock just after the CDP connection closes.
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
