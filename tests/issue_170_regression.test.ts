import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Frame } from 'playwright-core';
import type { ChallengeJob, PageSummary } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #170: a drag-to-end slider in an iframe modal was `slider` when it had rendered before the first look and
// stayed `interactive` when it had not: a later look compared the top document only, and nothing changes there.

/** The modal's document: the challenge's words at once, its slider when `draw()` runs. The names carry no provider's mark. */
const FRAME = `<!doctype html><meta charset="utf-8"><title>安全验证</title>
<style>.track{position:relative;width:300px;height:36px;background:#eee}.grip{display:block;width:40px;height:36px;background:#fff;cursor:pointer}</style>
<p>请完成安全验证</p><div id="root"></div>
<script>function draw(){document.getElementById('root').innerHTML='<div class="track"><span class="grip btn_slide"></span></div>'}
const delay = Number(new URLSearchParams(location.search).get('delay')); if (delay === 0) draw(); addEventListener('message', event => { if (event.data === 'draw') draw(); });</script>`;
const RESULTS = Array.from({ length: 80 }, (_, n) => `<li>Printer ${n}, with cable and one year of warranty</li>`).join('');
const search = (frame: string) => `<!doctype html><meta charset="utf-8"><title>Search results</title><h1>Printers</h1><ul>${RESULTS}</ul>
<iframe src="${frame}" style="position:fixed;left:200px;top:120px;width:420px;height:300px"></iframe>`;

async function browser(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-170-'));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const port = (server.address() as { port: number }).port;
    res.end(url.pathname === '/captcha' ? FRAME : search(`http://localhost:${port}/captcha?delay=${url.searchParams.get('delay')}`));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = loadConfig('server', { quiet: true });
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 50, restoreWorkspace: false, openHomeOnStartup: false, ambientMouse: { ...config.browser.ambientMouse, enabled: false }, hygiene: { reconcileIntervalMs: 0 } };
  config.audit = { ...config.audit, directory: join(root, 'audit'), captureScreenshots: false };
  config.network = { ...config.network, checkEgress: false };
  // No Python: a local attempt starts and fails, which is enough to see that the slider was taken for one.
  config.challenge = { ...config.challenge, pythonCommand: './.missing/python', pythonFallback: '__missing_python__', ocrPrewarm: 'off', maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  t.after(async () => { await runtime.close(); server.closeAllConnections(); server.close(); removeDir(root); });
  const open = async (delay: number | 'message', prepare: (frame: Frame) => void = () => undefined) => {
    const tab = await runtime.tabs('new', undefined, `${site}/?delay=${delay}`) as PageSummary;
    const page = await runtime.getPage(tab.id);
    const draw = async () => { await page.evaluate(() => document.querySelector('iframe')!.contentWindow!.postMessage('draw', '*')); await page.frames()[1].waitForSelector('.grip'); };
    await page.frameLocator('iframe').locator('p').waitFor();
    prepare(page.frames()[1]);
    await runtime.read(tab.id);
    const jobs = () => challenges.list().filter(job => job.pageId === tab.id);
    return { id: tab.id, page, draw, jobs };
  };
  const events = (action: string) => runtime.audit.list(500, event => event.action === action);
  return { runtime, challenges, open, events };
}
const seen = (job: ChallengeJob) => ({ kind: job.kind, ocrAttempts: job.ocrAttempts, status: job.status });

test('#170: a slider in a frame is a slider whether it rendered before the first look or after it', { timeout: 60000 }, async t => {
  const f = await browser(t);
  const early = await f.open(0);
  const late = await f.open('message');
  assert.deepEqual(seen(early.jobs()[0]), { kind: 'slider', ocrAttempts: 1, status: 'ai_recovery_required' });
  assert.deepEqual(seen(late.jobs()[0]), { kind: 'interactive', ocrAttempts: 0, status: 'ai_recovery_required' }, 'the words are there, the slider is not');
  const settled = f.events('challenge.still_present').length;
  await f.runtime.read(late.id);
  assert.equal(f.events('challenge.still_present').length, settled, 'nothing rendered since: no full check');
  await late.draw();
  const read = await f.runtime.read(late.id);
  assert.deepEqual(late.jobs().map(seen), [seen(early.jobs()[0])], 'the same widget, the same classification, the same job');
  assert.equal(read.challenge?.kind, 'slider');
  assert.equal(f.events('challenge.reclassified').length, 1);
  await f.runtime.snapshot(late.id);
  assert.equal(late.jobs()[0].ocrAttempts, 1, 'one local attempt, not one per look');
});

test('#170: a frame that does not answer in time is asked again, even when nothing changes in it', { timeout: 60000 }, async t => {
  const f = await browser(t);
  let refused = 0;
  const tab = await f.open(0, frame => {
    const evaluate = frame.evaluate.bind(frame) as (script: unknown, arg?: unknown) => Promise<unknown>;
    frame.evaluate = (async (script: unknown, arg?: unknown) => {
      if (!refused && String(script).includes('data-agent-challenge-')) { refused++; throw new Error('no answer within 1500 ms'); }
      return evaluate(script, arg);
    }) as typeof frame.evaluate;
  });
  assert.equal(refused, 1);
  assert.equal(tab.jobs()[0].kind, 'interactive', 'known by its words only');
  await f.runtime.read(tab.id);
  assert.deepEqual(tab.jobs().map(seen), [{ kind: 'slider', ocrAttempts: 1, status: 'ai_recovery_required' }]);
});

test('#170: a job that waits for a person is named rightly too, but not worked on', { timeout: 60000 }, async t => {
  const f = await browser(t);
  const tab = await f.open('message');
  const [job] = tab.jobs();
  await f.challenges.command('ai_failed', job.id);
  await f.challenges.command('ai_failed', job.id);
  assert.equal(job.status, 'human_required');
  await tab.draw();
  await f.runtime.read(tab.id);
  assert.deepEqual(seen(job), { kind: 'slider', ocrAttempts: 0, status: 'human_required' });
});
