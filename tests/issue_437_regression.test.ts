// Issue #437. Words say what to look for, and only something to work or to look at is a check: a form stays a form
// whatever its page mentions, and a check beside it is one all the same, also in a frame. The pages that look alike are
// in challenge_lookalikes.test.ts; here are the rules, and what the look into frames may cost.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Frame } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { challengeFrame, challengePage, FACTS, waitingPage, worthChecking } from '../src/challenge/classifier.js';
import { DRAWN } from '../src/challenge/renderState.js';
import type { PageFacts } from '../src/challenge/settle.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

const facts = (over: Partial<PageFacts> = {}): PageFacts => ({ title: '', length: 300, textSignal: false, field: false, widget: false, knownFrame: false, frames: 0, ...over });

test('words beside a form are about the form, and a widget beside it is a check', () => {
  const said = { title: 'Security check', textSignal: true, strongSignal: true };
  assert.equal(challengePage(facts(said)), true, 'nothing else is there yet');
  for (const form of [{ otpForm: true, form: true }, { form: true }]) {
    assert.equal(challengePage(facts({ ...said, ...form })), false);
    assert.equal(challengePage(facts({ ...said, ...form, widget: true })), true);
    assert.equal(challengePage(facts({ ...form, captchaImage: true })), true);
    assert.equal(worthChecking(facts({ ...form, frames: 1 })), true, 'what the frame holds is not known yet');
    assert.equal(worthChecking(facts({ ...form, textSignal: true })), false);
  }
});

test('a frame beside other content has to show a check or ask for one plainly; an empty page is its frame', () => {
  const mentions = facts({ length: 60, textSignal: true, controls: true });
  assert.deepEqual([challengeFrame(mentions, facts({ length: 9000 })), challengeFrame(mentions, facts({ length: 20 })), challengeFrame(mentions)], [false, true, true]);
  assert.equal(challengeFrame({ ...mentions, strongSignal: true }, facts({ length: 9000 })), true);
  assert.equal(challengeFrame(facts({ widget: true }), facts({ length: 9000 })), true);
});

test('the title of a waiting page counts in every language until the page itself says what it waits for', () => {
  for (const title of ['Just a moment...', '请稍候…', 'しばらくお待ちください...', 'Un momento…', 'Nur einen Moment…', 'Один момент…', 'Um momento…']) {
    assert.equal(waitingPage(facts({ title })), true, title);
    assert.equal(waitingPage(facts({ title, waiting: false })), false, 'a ticket is being printed');
  }
  assert.equal(waitingPage(facts({ title: 'Just a moment in history' })), false);
});

const ARTICLE = Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${i} about boats and the weather.</p>`).join('');
const CODE = '<h1>Enter your code</h1><p>We sent a 6-digit code to the number ending in 42.</p><form><input autocomplete="one-time-code"><button>Continue</button></form>';
const PAGES: Record<string, string> = {
  '/code': `${CODE}<iframe src="%OTHER%/late" width="420" height="300"></iframe>`,
  '/late': `<div id="root"></div><script>onmessage = () => { root.innerHTML = '<div style="position:relative"><canvas width="300" height="150"></canvas><canvas width="44" height="44" style="position:absolute;left:0;top:40px"></canvas></div><div style="position:relative;width:300px;height:40px;background:#dde"><div style="position:absolute;left:0;width:40px;height:40px;background:#48f;cursor:grab"></div></div>'; };</script>`,
  '/news': `<h1>News</h1><iframe src="%OTHER%/ad" width="300" height="200"></iframe><iframe src="%OTHER%/ad" width="300" height="200"></iframe>${ARTICLE}`,
  '/outer': '<h1>安全验证</h1><iframe src="%OTHER%/inner" width="500" height="260"></iframe>',
  '/inner': '<p>我们已向尾号 42 的手机发送 6 位短信验证码。</p><form><input name="f1" aria-label="验证码"><button>继续</button></form>',
  '/ad': '<p>Cheap ferries</p><button>Buy</button>',
  '/stuck': `<h1>News</h1><iframe src="%OTHER%/busy" width="300" height="200"></iframe>${ARTICLE}`,
  '/busy': '<p>Loading</p><script>setTimeout(() => { for (;;); }, 50);</script>'
};

async function open(t: TestContext) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Halden Ferries</title>${(PAGES[req.url ?? ''] ?? '').replaceAll('%OTHER%', `http://localhost:${(server.address() as { port: number }).port}`)}`);
  });
  await new Promise<void>(done => server.listen(0, done));
  const root = mkdtempSync(join(tmpdir(), 'wm-437-')), config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), settleMs: 60, restoreWorkspace: false });
  Object.assign(config.audit, { directory: join(root, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  t.after(async () => { await runtime.close(); await capabilities.close(); server.closeAllConnections(); server.close(); removeDir(root); });
  const broker = new ChallengeBroker(runtime, config, capabilities), { id } = await runtime.tabs('new') as { id: number };
  const go = async (path: string) => { await runtime.navigateAction(id, 'url', `http://127.0.0.1:${(server.address() as { port: number }).port}${path}`); return await runtime.getPage(id); };
  return { runtime, broker, id, go };
}

test('a check that a frame draws beside the form for a code is noticed at the next look', { timeout: 60_000 }, async t => {
  const { broker, runtime, id, go } = await open(t), page = await go('/code');
  await page.frames()[1].waitForLoadState('load');
  assert.equal(await broker.recheck(id), undefined, 'a form for a code and an empty frame');
  await page.evaluate(() => document.querySelector('iframe')!.contentWindow!.postMessage('draw', '*'));
  await page.frames()[1].waitForSelector('canvas');
  assert.equal((await runtime.read(id)).challenge?.kind, 'slider');
});

test('a document that a script has just emptied is looked at like any other', { timeout: 60_000 }, async t => {
  const { broker, id, go } = await open(t), page = await go('/ad');
  await page.evaluate(() => document.documentElement.remove());
  assert.equal(await broker.onSettled(id), null);
});

test('frames that stay as they are are not asked again', { timeout: 60_000 }, async t => {
  const { broker, id, go } = await open(t), page = await go('/news'), asked = { facts: 0, drawn: 0 };
  for (const frame of page.frames().slice(1)) {
    await frame.waitForLoadState('load');
    const evaluate = frame.evaluate.bind(frame) as (script: unknown, arg?: unknown) => Promise<unknown>;
    frame.evaluate = (async (script: unknown, arg?: unknown) => { if (script === FACTS) asked.facts++; if (script === DRAWN) asked.drawn++; return evaluate(script, arg); }) as Frame['evaluate'];
  }
  assert.equal(await broker.onSettled(id), null);
  asked.facts = asked.drawn = 0;
  for (let i = 0; i < 3; i++) { assert.equal(await broker.onSettled(id), null); assert.equal(await broker.recheck(id), undefined); }
  assert.deepEqual(asked, { facts: 0, drawn: 12 }, 'a few counts of each of the two frames, six times');
  await page.frames()[1].evaluate(() => document.body.append(document.createElement('hr')));
  await broker.recheck(id);
  assert.equal(asked.facts, 2, 'something has changed in one of them');
});

test('words outside and the form for a code in a frame are no check, however often the page is looked at', { timeout: 60_000 }, async t => {
  const { broker, id, go } = await open(t), page = await go('/outer');
  await page.frames()[1].waitForLoadState('load');
  await broker.recheck(id);
  for (const job of broker.list()) await broker.command('cancel', job.id);
  for (let i = 0; i < 3; i++) assert.equal(await broker.onSettled(id), null, `look ${i + 1}`);
});

test('a frame that never answers holds up one look and not every one', { timeout: 60_000 }, async t => {
  const { broker, id, go } = await open(t);
  await go('/stuck');
  await new Promise(done => setTimeout(done, 300));
  await broker.recheck(id);
  const times: number[] = [];
  for (let i = 0; i < 3; i++) { const from = Date.now(); assert.equal(await broker.recheck(id), undefined); times.push(Date.now() - from); }
  assert.ok(Math.min(...times) < 1200, `looks took ${times.join(', ')} ms, and a frame has 1.5 s for its first answer`);
});
