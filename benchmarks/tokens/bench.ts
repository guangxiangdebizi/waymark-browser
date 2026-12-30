import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { loadConfig } from '../../src/config.js';
import { runAs, type Actor } from '../../src/audit/Actor.js';
import { measureToolSchemas } from './schemas.js';

interface TierResult {
  tier: string;
  calls: number;
  responseChars: number;
  estTokens: number;
  reductionVsL0Pct: number;
  domMutations: number;
  durationMs: number;
}
/** What it cost to have the script of the last tier: once, however often it runs afterwards. */
interface Learning { sessions: number; steps: number; inputs: string[]; synthesizeChars: number; validationChars: number }

const CHARS_PER_TOKEN = 4;
const estTok = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);

interface Task { applicant: string; reviewer: string }
/** The script is made from the first and measured on the second; no applicant and no reviewer is in both. */
const LEARNING: Task[] = [{ applicant: '101', reviewer: 'Ada Byron' }, { applicant: '102', reviewer: 'Grace' }, { applicant: '103', reviewer: 'Edsger W' }];
const VALIDATION: Task = { applicant: '150', reviewer: 'Barbara L' };
const TEST: Task[] = [{ applicant: '201', reviewer: 'Donald Knuth' }, { applicant: '202', reviewer: 'Radia P' }];

function fixtureHtml(applicant: string) {
  const catalog = Array.from({ length: 18 }, (_, i) =>
    `<div class="row"><h3>Candidate #${i + 1}</h3><p>Senior engineer profile summary line with structured skills matching Waymark automation benchmark.</p><a href="#item-${i + 1}">View Detail ${i + 1}</a></div>`
  ).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Waymark Token Benchmark</title></head><body>
    <h1>Applicant Workflow</h1>
    ${catalog}
    <form id="wf">
      <label>Reviewer <input id="reviewer" type="text" /></label>
      <label><input id="verify" type="checkbox" /> Verified Profile</label>
      <button id="preview-btn" type="button">Preview</button>
      <button id="submit-btn" type="button">Approve</button>
    </form>
    <h2 id="status">Idle</h2>
    <script>
      const status = text => { document.getElementById('status').textContent = text; };
      document.getElementById('preview-btn').onclick = () => status('Preview Ready');
      document.getElementById('submit-btn').onclick = () => fetch('/approve/${applicant}', { method: 'POST', body: JSON.stringify({ reviewer: document.getElementById('reviewer').value, verified: document.getElementById('verify').checked }) }).then(() => status('Approved'));
      window.__domMutations = 0;
      new MutationObserver(list => {
        // Every change of any kind, but for the one the page makes itself when a button is clicked (#103).
        for (const m of list) if (m.target.id !== 'status') window.__domMutations++;
      }).observe(document.documentElement, { attributes: true, childList: true, characterData: true, subtree: true });
    </script>
  </body></html>`;
}

/** What the server was sent. The measure of a pass is this and not what the page shows. */
const received: Array<Task & { verified: boolean }> = [];
function checkReceipts(tier: string, tasks: Task[]) {
  const wanted = tasks.map(task => ({ ...task, verified: true }));
  if (JSON.stringify(received) !== JSON.stringify(wanted)) throw new Error(`${tier}: the server received ${JSON.stringify(received)} and not ${JSON.stringify(wanted)}`);
  received.length = 0;
}

const actor = (session: string): Actor => ({ agent: `bench-${session}`, session, source: 'declared', transport: 'mcp-session', isolation: 'per-connection' });
type Track = <T>(result: T) => T;
type Pass = (runtime: BrowserRuntime, page: number, task: Task, url: string, track: Track) => Promise<void>;
const byName = (refs: Record<string, { ref: string; name: string }>, name: string) => Object.values(refs).find(item => item.name === name)!.ref;

/** Full snapshots and reads, one action per call. */
const fullPass: Pass = async (runtime, page, task, _url, track) => {
  const { refs } = track(await runtime.snapshot(page));
  track(await runtime.read(page));
  track(await runtime.act({ page, kind: 'fill', fields: [{ ref: byName(refs, 'Reviewer'), value: task.reviewer }, { ref: byName(refs, 'Verified Profile'), value: 'true' }] }));
  track(await runtime.snapshot(page));
  track(await runtime.act({ page, kind: 'click', ref: byName(refs, 'Preview') }));
  track(await runtime.read(page));
  track(await runtime.act({ page, kind: 'click', ref: byName(refs, 'Approve'), expect: { text: 'Approved' } }));
  track(await runtime.snapshot(page));
};

/** The same calls, answered with what changed. */
const deltaPass: Pass = async (runtime, page, task, _url, track) => {
  const { refs } = track(await runtime.snapshot(page, { since: 'last' }));
  track(await runtime.read(page, undefined, 'text', { ifNoneMatch: 'last' }));
  track(await runtime.act({ page, kind: 'fill', fields: [{ ref: byName(refs, 'Reviewer'), value: task.reviewer }, { ref: byName(refs, 'Verified Profile'), value: 'true' }] }));
  track(await runtime.snapshot(page, { since: 'last' }));
  track(await runtime.act({ page, kind: 'click', ref: byName(refs, 'Preview') }));
  track(await runtime.read(page, undefined, 'text', { ifNoneMatch: 'last' }));
  track(await runtime.act({ page, kind: 'click', ref: byName(refs, 'Approve'), expect: { text: 'Approved' } }));
  track(await runtime.snapshot(page, { since: 'last' }));
};

/** One call that needs no snapshot: the steps are written by who knows the page. */
const batchPass: Pass = async (runtime, page, task, _url, track) => {
  track(await runtime.batch({ page, steps: [
    { kind: 'fill', find: { role: 'textbox', name: 'Reviewer' }, value: task.reviewer },
    { kind: 'fill', find: { role: 'checkbox', name: 'Verified Profile' }, value: 'true' },
    { kind: 'click', find: { role: 'button', name: 'Preview' }, expect: { text: 'Preview Ready', timeoutMs: 2000 } },
    { kind: 'click', find: { role: 'button', name: 'Approve' }, expect: { text: 'Approved', timeoutMs: 2000 } }
  ] }));
};

const scriptPass: Pass = async (runtime, page, task, _url, track) => {
  const run = track(await runtime.manageScripts({ action: 'run', name: 'bench_approve', page, inputs: { applicants: task.applicant, reviewer: task.reviewer } })) as { ok: boolean };
  if (!run.ok) throw new Error(`The script did not reach its end state: ${JSON.stringify(run)}`);
};

async function measure(runtime: BrowserRuntime, tab: number, base: string, tier: string, session: string, pass: Pass, navigates = false): Promise<TierResult> {
  let calls = 0, responseChars = 0, domMutations = 0, durationMs = 0;
  const track: Track = result => { calls++; responseChars += JSON.stringify(result ?? null).length; return result; };
  for (const task of TEST) {
    const url = `${base}applicants/${task.applicant}`, page = await runtime.getPage(tab);
    if (!navigates) await runtime.navigateAction(tab, 'url', url);
    const start = Date.now();
    await runAs(actor(session), () => pass(runtime, tab, task, url, track));
    durationMs += Date.now() - start;
    domMutations += await page.evaluate(() => (window as unknown as { __domMutations: number }).__domMutations);
  }
  checkReceipts(tier, TEST);
  return { tier, calls, responseChars, estTokens: estTok(responseChars), reductionVsL0Pct: 0, domMutations, durationMs };
}

/** The script comes out of the ledger of runs that read the page like the first tier did. Nothing of it is written here. */
async function learn(runtime: BrowserRuntime, tab: number, base: string): Promise<Learning> {
  for (const [i, task] of LEARNING.entries()) {
    await runAs({ ...actor(`learn-${i}`), pace: 'fast' }, async () => {
      await runtime.navigateAction(tab, 'url', `${base}applicants/${task.applicant}`);
      await fullPass(runtime, tab, task, '', result => result);
    });
  }
  checkReceipts('learning', LEARNING);
  const made = await runtime.manageScripts({ action: 'synthesize', name: 'bench_approve', session: LEARNING.map((_, i) => `learn-${i}`) }) as { steps: unknown[]; inputs: Array<{ name: string }> };
  const validated = await runtime.manageScripts({ action: 'validate', name: 'bench_approve', inputs: { applicants: VALIDATION.applicant, reviewer: VALIDATION.reviewer } }) as { ok: boolean };
  if (!validated.ok) throw new Error(`The induced script did not validate: ${JSON.stringify(validated)}`);
  checkReceipts('validation', [VALIDATION]);
  return { sessions: LEARNING.length, steps: made.steps.length, inputs: made.inputs.map(input => input.name), synthesizeChars: JSON.stringify(made).length, validationChars: JSON.stringify(validated).length };
}

async function runBenchmark(): Promise<{ results: TierResult[]; learning: Learning }> {
  const dir = mkdtempSync(join(tmpdir(), 'wm-token-bench-'));
  const srv = createServer((req, res) => {
    const [, kind, applicant] = (req.url ?? '').split('/');
    if (kind === 'approve') {
      let body = '';
      req.on('data', part => { body += part; }).on('end', () => { received.push({ applicant, ...JSON.parse(body) as { reviewer: string; verified: boolean } }); res.end('ok'); });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fixtureHtml(applicant));
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}/`;
  const config = loadConfig('server', { quiet: true });
  config.browser.headless = true;
  config.browser.userDataDir = join(dir, 'profile');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.browser.ambientMouse.enabled = false;
  config.browser.settleMs = 40;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
  try {
    const { id } = await runtime.tabs('new', undefined, base) as { id: number };
    const results = [
      await measure(runtime, id, base, 'L0_naive_full', 's-l0', fullPass),
      await measure(runtime, id, base, 'L1_incremental_delta', 's-l1', deltaPass),
      await measure(runtime, id, base, 'L2_zero_dom_batch_expect', 's-l2', batchPass)
    ];
    const learning = await learn(runtime, id, base);
    results.push(await measure(runtime, id, base, 'L3_induced_script_replay', 's-l3', scriptPass, true));
    const full = results[0].responseChars;
    return { results: results.map(row => ({ ...row, reductionVsL0Pct: Number((100 * (1 - row.responseChars / full)).toFixed(1)) })), learning };
  } finally {
    await runtime.close();
    srv.close();
    // Chromium lets go of its profile a moment after it has closed; a folder left in the temp directory is no reason to lose the results.
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => undefined);
  }
}

const outDir = resolve('benchmarks/tokens');
mkdirSync(outDir, { recursive: true });
const saved = join(outDir, 'results.json');
const toolSchemas = await measureToolSchemas(CHARS_PER_TOKEN);
// `--schemas` measures the tool lists only, which needs no browser, and keeps the other numbers as they are.
const kept = process.argv.includes('--schemas') ? JSON.parse(readFileSync(saved, 'utf8')) as { measuredAt: string; results: TierResult[]; learning: Learning } : undefined;
const { results, learning } = kept ?? await runBenchmark();
writeFileSync(saved, JSON.stringify({ measuredAt: kept?.measuredAt ?? new Date().toISOString(), charsPerToken: CHARS_PER_TOKEN, results, learning, toolSchemas: { measuredAt: new Date().toISOString(), profiles: toolSchemas } }, null, 2));
const rows = results.map(r => `| ${r.tier} | ${r.calls} | ${r.responseChars} | ${r.estTokens} | ${r.reductionVsL0Pct}% | ${r.domMutations} | ${r.durationMs}ms |`).join('\n');
const schemaRows = toolSchemas.map(r => `| \`${r.profile}\` | ${r.tools} | ${r.chars} | ${r.estTokens} | ${r.reductionVsFullPct}% |`).join('\n');
writeFileSync(join(outDir, 'README.md'), `# Waymark Token-Saving Ablation Benchmark\n\n> For paper numbers use [\`benchmarks/ablation/\`](../ablation/README.md) (#146): the figures below are tool-reply characters divided by four, without a model or its usage.\n\nReproduce: \`npm run bench:tokens\`\n\n| Tier | Calls | Response Chars | Est. Tokens | Reduction vs L0 | DOM Mutations | Duration |\n|---|---:|---:|---:|---:|---:|---:|\n${rows}\n\nEvery tier does the same two tasks: open an applicant, enter the reviewer, tick the box, preview and approve. The server's record of what it was sent decides whether a tier did them. L3 also opens the address itself; the others are given the open page. Its script is made by \`synthesize\` from ${learning.sessions} other applicants with other reviewers and has ${learning.steps} steps and the inputs ${learning.inputs.map(name => `\`${name}\``).join(' and ')}. Having it costs ${learning.synthesizeChars + learning.validationChars} characters once (${learning.synthesizeChars} for \`synthesize\`, ${learning.validationChars} for its validation run), and a run that leaves the way hands the remaining steps back to the model.\n\n## Tool schemas\n\nWhat \`tools/list\` answers for each [tool profile](../../docs/tool-profiles.md); a client loads it before the first call, and most send it to the model on every turn. Without a browser: \`npm run bench:tokens -- --schemas\`\n\n| Profile | Tools | Chars | Est. Tokens | Reduction vs full |\n|---|---:|---:|---:|---:|\n${schemaRows}\n`);
console.table(results);
console.table(toolSchemas);
