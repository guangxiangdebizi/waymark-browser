import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { loadConfig } from '../../src/config.js';
import { runAs, type Actor } from '../../src/audit/Actor.js';

interface TierResult {
  tier: string;
  calls: number;
  responseChars: number;
  estTokens: number;
  reductionVsL0Pct: number;
  domMutations: number;
  durationMs: number;
}

const CHARS_PER_TOKEN = 4;
const estTok = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);

function fixtureHtml() {
  const catalog = Array.from({ length: 18 }, (_, i) =>
    `<div class="row"><h3>Candidate #${i + 1}</h3><p>Senior engineer profile summary line with structured skills matching Waymark automation benchmark.</p><a href="#item-${i + 1}">View Detail ${i + 1}</a></div>`
  ).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Waymark Token Benchmark</title></head><body>
    <h1>Applicant Workflow</h1>
    ${catalog}
    <form id="wf">
      <label>Reviewer <input id="reviewer" type="text" /></label>
      <label><input id="verify" type="checkbox" /> Verified Profile</label>
      <button id="preview-btn" type="button" onclick="document.getElementById('status').textContent='Preview Ready'">Preview</button>
      <button id="submit-btn" type="button" onclick="document.getElementById('status').textContent='Approved'">Approve</button>
    </form>
    <div id="status">Idle</div>
    <script>
      window.__domMutations = 0;
      new MutationObserver(list => {
        for (const m of list) if (m.attributeName === 'data-agent-ref') window.__domMutations++;
      }).observe(document.documentElement, { attributes: true, subtree: true });
    </script>
  </body></html>`;
}

async function measureCalls<T>(actor: Actor, fn: (track: (res: unknown) => void) => Promise<T>) {
  let calls = 0;
  let responseChars = 0;
  const start = Date.now();
  const track = (res: unknown) => {
    calls++;
    responseChars += JSON.stringify(res ?? null).length;
  };
  await runAs(actor, () => fn(track));
  return { calls, responseChars, durationMs: Date.now() - start };
}

async function resetPage(runtime: BrowserRuntime, pageId: number, url: string) {
  await runtime.navigateAction(pageId, 'url', url);
  const page = await runtime.getPage(pageId);
  await page.evaluate(() => { (window as any).__domMutations = 0; });
  return page;
}

async function runBenchmark(): Promise<TierResult[]> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-token-bench-'));
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixtureHtml());
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
  const config = loadConfig('server', { quiet: true });
  config.browser.headless = true;
  config.browser.userDataDir = join(dir, 'profile');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.browser.ambientMouse.enabled = false;
  config.browser.settleMs = 40;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));

  try {
    const tab = await runtime.tabs('new', undefined, url) as { id: number };
    const results: TierResult[] = [];
    const actorL0: Actor = { agent: 'bench-l0', session: 's-l0', source: 'header', isolation: 'shared' };
    const actorL1: Actor = { agent: 'bench-l1', session: 's-l1', source: 'header', isolation: 'shared' };

    // L0: Naive full snapshot + read + single act repeated for 2 passes
    const p0 = await resetPage(runtime, tab.id, url);
    const l0 = await measureCalls(actorL0, async track => {
      for (let pass = 0; pass < 2; pass++) {
        const snap1 = await runtime.snapshot(tab.id); track(snap1);
        track(await runtime.read(tab.id));
        const verifyRef = Object.values(snap1.refs).find(r => r.name === 'Verified Profile')!.ref;
        const previewRef = Object.values(snap1.refs).find(r => r.name === 'Preview')!.ref;
        const approveRef = Object.values(snap1.refs).find(r => r.name === 'Approve')!.ref;
        track(await runtime.act({ page: tab.id, kind: 'fill', fields: [{ ref: verifyRef, value: 'true' }] }));
        const snap2 = await runtime.snapshot(tab.id); track(snap2);
        track(await runtime.act({ page: tab.id, kind: 'click', ref: previewRef }));
        track(await runtime.read(tab.id));
        track(await runtime.act({ page: tab.id, kind: 'click', ref: approveRef }));
        const snap3 = await runtime.snapshot(tab.id); track(snap3);
      }
    });
    const mut0 = await p0.evaluate(() => (window as any).__domMutations as number);
    results.push({ tier: 'L0_naive_full', ...l0, estTokens: estTok(l0.responseChars), reductionVsL0Pct: 0, domMutations: mut0 });

    // L1: Incremental snapshot {since:'last'} + read {ifNoneMatch:'last'}
    const p1 = await resetPage(runtime, tab.id, url);
    const l1 = await measureCalls(actorL1, async track => {
      let cachedRefs: Record<string, { ref: string; name: string }> = {};
      for (let pass = 0; pass < 2; pass++) {
        const snap1 = await runtime.snapshot(tab.id, { since: 'last' }); track(snap1);
        if (Object.keys(snap1.refs).length) cachedRefs = { ...cachedRefs, ...snap1.refs };
        track(await runtime.read(tab.id, undefined, 'text', { ifNoneMatch: 'last' }));
        const findRef = (name: string) => Object.values(cachedRefs).find(r => r.name === name)?.ref!;
        track(await runtime.act({ page: tab.id, kind: 'fill', fields: [{ ref: findRef('Verified Profile'), value: 'true' }] }));
        track(await runtime.snapshot(tab.id, { since: 'last' }));
        track(await runtime.act({ page: tab.id, kind: 'click', selector: '#preview-btn' }));
        track(await runtime.read(tab.id, undefined, 'text', { ifNoneMatch: 'last' }));
        track(await runtime.act({ page: tab.id, kind: 'click', selector: '#submit-btn' }));
        track(await runtime.snapshot(tab.id, { since: 'last' }));
      }
    });
    const mut1 = await p1.evaluate(() => (window as any).__domMutations as number);
    results.push({ tier: 'L1_incremental_delta', ...l1, estTokens: estTok(l1.responseChars), reductionVsL0Pct: Number((100 * (1 - l1.responseChars / l0.responseChars)).toFixed(1)), domMutations: mut1 });

    // L2: Zero-DOM find + batch + expect
    const p2 = await resetPage(runtime, tab.id, url);
    const l2 = await measureCalls({ agent: 'bench-l2', session: 's-l2', source: 'header', isolation: 'shared' }, async track => {
      for (let pass = 0; pass < 2; pass++) {
        track(await runtime.batch({
          page: tab.id,
          steps: [
            { kind: 'click', selector: '#verify' },
            { kind: 'click', text: 'Preview', expect: { text: 'Preview Ready', timeoutMs: 2000 } },
            { kind: 'click', find: { role: 'button', name: 'Approve' }, expect: { text: 'Approved', timeoutMs: 2000 } }
          ]
        }));
      }
    });
    const mut2 = await p2.evaluate(() => (window as any).__domMutations as number);
    results.push({ tier: 'L2_zero_dom_batch_expect', ...l2, estTokens: estTok(l2.responseChars), reductionVsL0Pct: Number((100 * (1 - l2.responseChars / l0.responseChars)).toFixed(1)), domMutations: mut2 });

    // L3: Distill declarative script once from L0 and replay twice
    await runtime.manageScripts({
      action: 'save',
      name: 'bench_approve',
      steps: [
        { kind: 'click', selector: '#verify' },
        { kind: 'click', text: 'Preview', expect: { text: 'Preview Ready', timeoutMs: 2000 } },
        { kind: 'click', selector: '#submit-btn', expect: { text: 'Approved', timeoutMs: 2000 } }
      ]
    });
    const p3 = await resetPage(runtime, tab.id, url);
    const l3 = await measureCalls({ agent: 'bench-l3', session: 's-l3', source: 'header', isolation: 'shared' }, async track => {
      for (let pass = 0; pass < 2; pass++) {
        track(await runtime.manageScripts({ action: 'run', name: 'bench_approve', page: tab.id }));
      }
    });
    const mut3 = await p3.evaluate(() => (window as any).__domMutations as number);
    results.push({ tier: 'L3_distilled_script_replay', ...l3, estTokens: estTok(l3.responseChars), reductionVsL0Pct: Number((100 * (1 - l3.responseChars / l0.responseChars)).toFixed(1)), domMutations: mut3 });

    return results;
  } finally {
    await runtime.close();
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const results = await runBenchmark();
const outDir = resolve('benchmarks/tokens');
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'results.json'), JSON.stringify({ measuredAt: new Date().toISOString(), charsPerToken: CHARS_PER_TOKEN, results }, null, 2));
const rows = results.map(r => `| ${r.tier} | ${r.calls} | ${r.responseChars} | ${r.estTokens} | ${r.reductionVsL0Pct}% | ${r.domMutations} | ${r.durationMs}ms |`).join('\n');
writeFileSync(join(outDir, 'README.md'), `# Waymark Token-Saving Ablation Benchmark\n\nReproduce: \`npm run bench:tokens\`\n\n| Tier | Calls | Response Chars | Est. Tokens | Reduction vs L0 | \`data-agent-ref\` Mutations | Duration |\n|---|---:|---:|---:|---:|---:|---:|\n${rows}\n`);
console.table(results);
