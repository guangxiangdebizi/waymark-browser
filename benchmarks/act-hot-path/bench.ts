/**
 * What one `act` costs on the wire and on the clock (#105, #101): a five-step local form, filled again and again.
 * Every DevTools command that leaves Waymark for the browser passes the proxy in this process, so it is counted there.
 *
 *   npx tsx benchmarks/act-hot-path/bench.ts [--rounds 10] [--tier standard_web] [--json out.json]
 *
 * The form is on this machine, so its input is brisk. --tier standard_web measures it as a page of the open web.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { runAs, type Actor } from '../../src/audit/Actor.js';
import { evaluateExpect } from '../../src/browser/Expect.js';
import { perceptionHarness, refOf } from '../../tests/fixtures/perception.js';

const args = process.argv.slice(2), option = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const tier = option('--tier');
const rounds = Number(option('--rounds') ?? 10);

// The proxy and Playwright use the same copy of ws. Playwright talks to the proxy and the proxy to the browser, so the
// socket that carries the most commands is the one to the browser.
const require = createRequire(import.meta.url);
const { ws: WebSocket } = require(join(dirname(require.resolve('playwright-core/package.json')), 'lib', 'utilsBundle.js')) as { ws: { prototype: { send(...given: unknown[]): void } } };
let sockets = new Map<string, Map<string, number>>();
const send = WebSocket.prototype.send;
WebSocket.prototype.send = function (this: { url?: string }, ...given: unknown[]) {
  if (this.url) try {
    const { method } = JSON.parse(String(given[0])) as { method?: string }, counts = sockets.get(this.url) ?? new Map<string, number>();
    if (method) sockets.set(this.url, counts.set(method, (counts.get(method) ?? 0) + 1));
  } catch { /* not a command */ }
  return send.apply(this, given);
};
const sum = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
const upstream = () => [...sockets.values()].sort((a, b) => sum(b) - sum(a))[0] ?? new Map<string, number>();

const FORM = `<title>Form</title><body><h1>Order</h1><form onsubmit="return false">
<label>Name <input id="name"></label><label>City <input id="city"></label>
<label>Size <select id="size"><option>S</option><option>M</option><option>L</option></select></label>
<label><input type="checkbox" id="ok"> I agree</label><button id="go" type="button">Send</button></form><p id="out">nothing</p>
<script>document.getElementById('go').onclick = () => { document.getElementById('out').textContent = 'sent ' + document.getElementById('name').value; };</script></body>`;

interface Sample { step: string; ms: number; calls: Record<string, number>; total: number }
async function measured(step: string, samples: Sample[], work: () => Promise<unknown>): Promise<void> {
  // Work of the step before (a picture for the ledger, a session that lingers) is not this one's.
  await new Promise(resolve => setTimeout(resolve, 1300));
  sockets = new Map();
  const start = performance.now();
  await work();
  const ms = performance.now() - start, counts = upstream();
  samples.push({ step, ms, calls: Object.fromEntries(counts), total: sum(counts) });
}
const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0; };

async function main() {
  const h = await perceptionHarness({ '/form': FORM }, config => {
    config.browser.settleMs = 250;
    Object.assign(config.browser, { inputRules: tier ? [{ origin: '*', tier }] : undefined });
  });
  const actor = { agent: 'bench', source: 'declared', transport: 'mcp-http', session: 'bench' } as Actor;
  const samples: Sample[] = [];
  try {
    const { id, page } = await h.open('/form');
    await runAs(actor, async () => {
      for (let round = 0; round < rounds; round++) {
        await page.reload();
        const text = (await h.runtime.snapshot(id)).text, ref = (name: RegExp) => refOf(text, name);
        const act = (step: string, input: Record<string, unknown>) => measured(step, samples, () => h.runtime.act({ page: id, ...input } as Parameters<typeof h.runtime.act>[0]));
        await act('fill name', { kind: 'fill', fields: [{ ref: ref(/"Name"/), value: `Ada ${round}` }] });
        await act('fill city', { kind: 'fill', fields: [{ ref: ref(/"City"/), value: 'Paris' }] });
        await act('select', { kind: 'select', ref: ref(/select /), value: 'M' });
        await act('check', { kind: 'click', ref: ref(/checkbox/) });
        await act('click', { kind: 'click', ref: ref(/"Send"/) });
        await measured('expect 1 s', samples, () => evaluateExpect(page, { text: 'never there', timeoutMs: 1000 }));
        await measured('snapshot', samples, () => h.runtime.snapshot(id));
      }
    });
  } finally { await h.close(); }
  const steps = [...new Set(samples.map(sample => sample.step))];
  const rows = steps.map(step => {
    const own = samples.filter(sample => sample.step === step), count = (method: string) => median(own.map(sample => sample.calls[method] ?? 0));
    return { step, medianMs: Math.round(median(own.map(sample => sample.ms))), commands: median(own.map(sample => sample.total)), attachToTarget: count('Target.attachToTarget'), createIsolatedWorld: count('Page.createIsolatedWorld'), getFrameTree: count('Page.getFrameTree'), evaluate: count('Runtime.evaluate'), callFunctionOn: count('Runtime.callFunctionOn') };
  });
  const acts = samples.filter(sample => !/expect|snapshot/.test(sample.step));
  const summary = { tier: tier ?? 'local_fixture', rounds, acts: acts.length, medianActMs: Math.round(median(acts.map(sample => sample.ms))), medianCommandsPerAct: median(acts.map(sample => sample.total)), rows };
  console.table(rows);
  console.log(JSON.stringify({ medianActMs: summary.medianActMs, medianCommandsPerAct: summary.medianCommandsPerAct }));
  const out = option('--json');
  if (out) writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`);
}
await main();
process.exit(0);
