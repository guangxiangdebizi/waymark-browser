import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import type { ChallengeSummary } from '../src/types.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { looking } from '../src/browser/session/looking.js';
import { errorPayload } from '../src/errors.js';
import { isTypeScript, sourceFiles } from '../scripts/source-metrics.mjs';
import type { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { LOOKS, pacedRuntime } from '../src/schedules/module.js';
import type { RunVisits } from '../src/schedules/visits.js';
import { perceptionHarness } from './fixtures/perception.js';

// Issue #222: noticing a challenge was a line in some of the calls that look at a page, and `evaluate` had none. A client
// that polls with it alone never learnt of a widget drawn after the page settled, and the local solver never ran.

const DRAW = `function draw(){document.title='安全验证';document.body.innerHTML='<p>请完成安全验证，向右拖动滑块</p><div class="slider-verify" style="position:relative;width:300px;height:36px;background:#eee"><span class="btn_slide" style="display:block;width:40px;height:36px;background:#fff;cursor:pointer"></span></div>'}`;
const page = (delay: number | undefined) => `<body><h1>Orders</h1><p id="state">loading</p><script>${DRAW}${delay === undefined ? '' : `;setTimeout(draw, ${delay})`}</script></body>`;

async function browser(t: TestContext) {
  const h = await perceptionHarness({ '/': page(undefined), '/late': page(1500), '/plain': `<title>Orders</title><body>${'<p>An order of printers, with cable</p>'.repeat(200)}</body>` }, config => {
    config.browser.allowPageScripts = true;
    // No Python: a local attempt starts and fails, which is enough to see that one was made.
    Object.assign(config.challenge, { pythonCommand: './.missing/python', pythonFallback: '__missing_python__', maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true });
  });
  const config = (h.runtime as unknown as { s: { config: ConstructorParameters<typeof ChallengeBroker>[1] } }).s.config;
  const challenges = new ChallengeBroker(h.runtime, config, h.capabilities);
  t.after(() => h.close());
  return { ...h, challenges, jobs: (id: number) => challenges.list().filter(job => job.pageId === id) };
}
type Reply = { challenge?: ChallengeSummary; result?: unknown };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('#222: a client that only evaluates gets the job, the local attempt and the challenge beside the result', { timeout: 90_000 }, async t => {
  const h = await browser(t), { id } = await h.open('/late');
  assert.equal(h.jobs(id).length, 0, 'nothing is there when the navigation settles');
  let last: Reply = {};
  for (let i = 0; i < 40 && !h.jobs(id).length; i++) { last = await h.runtime.evaluate(id, 'document.title') as Reply; await wait(100); }
  const [job] = h.jobs(id);
  assert.ok(job, 'evaluate alone registers the challenge');
  assert.equal(job.kind, 'slider');
  assert.equal(job.ocrAttempts, 1, 'and the local attempt ran');
  assert.equal(last.challenge?.id, job.id);
  assert.equal(last.result, '安全验证', 'the result is still the result');
  assert.equal((await h.runtime.evaluate(id, '1') as Reply).challenge?.id, job.id, 'as long as the job is open every reply says so');
  assert.equal(h.jobs(id)[0].ocrAttempts, 1, 'one attempt, not one per look');
  const failure = await h.runtime.evaluate(id, 'document.querySelector("#state").textContent').then(() => undefined, error => errorPayload(error));
  assert.match(failure!.error, /null/);
  assert.equal((failure!.challenge as ChallengeSummary).id, job.id, 'a script that found another page fails, and the failure says why');
});

test('#222: every way to look at a page notices, a wait also what came up while it waited', { timeout: 180_000 }, async t => {
  const h = await browser(t), { runtime } = h;
  const looks: Record<string, (id: number) => Promise<unknown>> = {
    evaluate: id => runtime.evaluate(id, 'document.title'), snapshot: id => runtime.snapshot(id), read: id => runtime.read(id), diff: id => runtime.diff(id),
    grep: id => runtime.grepSource(id, 'content'), 'grep in the snapshot': id => runtime.grepSource(id, 'ax'), screenshot: id => runtime.screenshot(id), pdf: id => runtime.pdf(id, {}),
    extract: id => runtime.extract(id, { fields: { title: 'p' } }), wait: id => runtime.wait(id, { kind: 'time', value: 10 }),
    batch: async id => (await runtime.batch({ page: id, steps: [{ kind: 'wait', ms: 10 }] })).steps[0]
  };
  for (const [name, look] of Object.entries(looks)) {
    const { id, page } = await h.open('/');
    assert.equal(((await look(id)) as Reply).challenge ?? undefined, undefined, `${name}: an ordinary page has none`);
    await page.evaluate('draw()');
    const { challenge } = await look(id) as Reply;
    assert.equal(challenge?.id, h.jobs(id)[0]?.id, name);
    assert.ok(challenge, name);
    await runtime.tabs('close', id);
  }
  const { id, page } = await h.open('/');
  await page.evaluate('void setTimeout(draw, 600)');
  const waited = await runtime.wait(id, { kind: 'text', value: 'Paid', timeout: 1500 });
  assert.equal(waited.matched, false);
  assert.equal(waited.challenge?.kind, 'slider', 'the widget came while it waited');
});

test('#222: a batch stops at a wait that ends on a new challenge, and goes on where the challenge is the work', { timeout: 60_000 }, async t => {
  const h = await browser(t), { id, page } = await h.open('/');
  await page.evaluate('void setTimeout(draw, 300)');
  const steps = [{ kind: 'wait' as const, ms: 1200 }, { kind: 'snapshot' as const }];
  const first = await h.runtime.batch({ page: id, steps });
  assert.equal(first.stoppedAt, 0, 'the steps after it were meant for another page');
  const known = await h.runtime.batch({ page: id, steps: [{ kind: 'wait', ms: 10 }, { kind: 'wait', ms: 10 }] });
  assert.equal(known.ok, true, 'as before for one that was known');
});

test('#222: an unchanged ordinary page costs one small look and no detection', { timeout: 60_000 }, async t => {
  const h = await browser(t), { id, page } = await h.open('/plain'), scripts: string[] = [];
  await h.runtime.evaluate(id, '1');
  const real = page.mainFrame().evaluate.bind(page.mainFrame());
  page.mainFrame().evaluate = (async (script: never, arg: never) => { scripts.push(String(script)); return await real(script, arg); }) as never;
  await h.runtime.evaluate(id, '1');
  assert.equal(scripts.filter(script => script.includes('knownFrame')).length, 1);
  assert.equal(scripts.filter(script => script.includes('data-agent-challenge-')).length, 0);
});

test('#222: a result is not held up by a solver that takes long, and the tab stays held until it is done', { timeout: 30_000 }, async () => {
  const summary = (status: string) => ({ id: 'j', status }) as ChallengeSummary;
  let held = 0, looks = 0, solved = () => {};
  const s = {
    alive: () => true, claim: async () => { held++; }, release: () => { held--; },
    pages: new Map(), tombstones: new Map(), timeout: () => 5000,
    recheckHook: async () => { looks++; if (looks === 2) await new Promise<void>(done => { solved = done; }); return looks === 1 ? undefined : summary('ocr_running'); }
  } as never;
  const started = Date.now(), reply = await looking(s, 1, async () => { await wait(1100); return { result: 'kept' }; });
  assert.equal(reply.result, 'kept');
  assert.equal(reply.challenge?.status, 'ocr_running');
  assert.ok(Date.now() - started < 9000);
  assert.equal(held, 1, 'the call has let go, the solver has not');
  solved(); await wait(20);
  assert.equal(held, 0);
});

/** Calls that enter a page and do not go through src/browser/session/looking.ts, each with the reason. */
const ENTERS_WITHOUT_LOOKING: Record<string, string> = {
  'src/browser/actions/ActionRunner.ts#actMetered': 'an act rechecks before it (executeCommittedAct) and again when it has settled',
  'src/browser/auth/CookieAuthService.ts#upload': 'rechecks before the files go in',
  'src/browser/auth/CookieAuthService.ts#download': 'gives a file and shows nothing of the page',
  'src/browser/perception/Extraction.ts#run': 'every pass looks (Extraction.look), as the list may scroll for minutes',
  'src/browser/session/NavigationService.ts#resolveNavigationTarget': 'the page is about to go; the settled hook looks at the next one'
};

test('#222: whatever enters a page looks for a challenge, or says here why not', () => {
  const found = new Set<string>();
  for (const path of sourceFiles('src/browser', isTypeScript) as string[]) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node, method?: string) => {
      const own = ts.isMethodDeclaration(node) ? node.name.getText() : method;
      if (ts.isMethodDeclaration(node) && /\.ops\.enter\(/.test(node.getText()) && !/\b(?:looking|noticing)\(/.test(node.getText())) found.add(`${path.replaceAll('\\', '/')}#${own}`);
      ts.forEachChild(node, child => visit(child, own));
    };
    visit(source);
  }
  assert.deepEqual([...found].sort(), Object.keys(ENTERS_WITHOUT_LOOKING).sort());
});

test('#222: a module that only looks rests the site as well, and one that extracts from an address waits for its turn', async () => {
  const refused: string[] = [], entered: string[] = [];
  const visits = { enter: async (url: string) => { entered.push(url); }, alone: (_profile: string, work: () => Promise<unknown>) => work(), refused: (url: string, _profile: string, reason: string) => { refused.push(`${reason} ${url}`); } } as unknown as RunVisits;
  const answers = async () => ({ page: 1, challenge: { id: 'c' } });
  const target = { profileOf: async () => 'shop', pageLocation: () => ({ origin: 'https://shop.example' }), read: answers, ...Object.fromEntries(LOOKS.map(name => [name, answers])) } as unknown as BrowserRuntime;
  const runtime = pacedRuntime(target, visits, new AbortController().signal, () => 0);
  for (const name of LOOKS) {
    refused.length = 0;
    await (runtime[name] as (...args: unknown[]) => Promise<unknown>)(1, {});
    assert.deepEqual(refused, ['challenge https://shop.example'], name);
  }
  await runtime.extract(undefined, {} as never, { url: 'https://shop.example/list' });
  assert.deepEqual(entered, ['https://shop.example/list']);
  // Every public call of the runtime that ends in the common path is in the list, or has a rule of its own in pacedRuntime.
  const looks = [...readFileSync('src/browser/perception/RuntimePerception.ts', 'utf8').matchAll(/^  (?:async )?(\w+)\(pageRef[^]*?^  \}/gm)].filter(([body]) => /\blooking\(/.test(body)).map(([, name]) => name);
  assert.ok(looks.length >= 5, looks.join());
  assert.deepEqual(looks.filter(name => !(LOOKS as readonly string[]).includes(name) && name !== 'read'), []);
});
