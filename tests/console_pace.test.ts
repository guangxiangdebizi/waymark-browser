import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import vm from 'node:vm';
import { chromium, type Browser } from 'playwright-core';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { waymarkHarness, type WaymarkHarness } from './fixtures/waymarkServer.js';

// #382: an agent that takes a step more often than the console reads again put that reading off for as long as it worked.
let h: WaymarkHarness, browser: Browser;
before(async () => { [h, browser] = await Promise.all([waymarkHarness({ '/work': '<title>Work</title><h1>Work</h1>' }), chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') })]); });
after(async () => { await browser.close(); await h.close(); });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('#382 the first word sets the time, a word during a reading asks for one more, and two readings never overlap', async () => {
  const window: { WaymarkPace?: (ms: number, read: () => Promise<void>) => () => void } = {};
  vm.runInNewContext(readFileSync('src/app/shell/console-pace.js', 'utf8'), { window, setTimeout });
  let begun = 0, open = 0, most = 0;
  const soon = window.WaymarkPace!(40, async () => { begun++; most = Math.max(most, ++open); await wait(30); open--; if (begun === 1) throw new Error('no answer'); });
  for (let i = 0; i < 40; i++) { soon(); await wait(10); }
  assert.ok(begun >= 3, `read ${begun} times under a stream without a pause`);
  assert.equal(most, 1);
  await wait(150);
  const settled = begun;
  await wait(120);
  assert.equal(begun, settled, 'and rests when nothing comes');
});

test('#382 a new task and a request for help are on Home within a second while another agent works without a pause', async () => {
  const [busy, late] = await Promise.all([h.agent('codex'), h.agent('claude-code')]);
  await busy.call('name_session', { name: 'Reads on and on' });
  const { data: { id } } = await busy.call('tabs', { action: 'new', url: `${h.base}/work` });
  const page = await browser.newPage(), asked: number[] = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/summary') asked.push(Date.now()); });
  await page.goto(`${h.waymark}/`);
  await page.getByText('Reads on and on').first().waitFor();
  let on = true;
  const stream = (async () => { while (on) { await busy.call('tabs', { action: 'list' }); await busy.call('read', { page: id, limit: 10 }); } })();
  try {
    await wait(500);
    asked.length = 0;
    await late.call('name_session', { name: 'Came later' });
    await late.call('tabs', { action: 'new', url: `${h.base}/work` });
    const began = Date.now();
    await page.getByText('Came later').first().waitFor({ timeout: 2500 });
    assert.ok(Date.now() - began < 1500, `${Date.now() - began} ms`);
    await wait(2000);
    const gaps = asked.slice(1).map((at, i) => at - asked[i]);
    assert.ok(asked.length > 2 && gaps.every(gap => gap >= 380), gaps.join(' '));
  } finally { on = false; await stream; await page.close(); }
});

test('the page of a long task gets its newest steps, the others when they are asked for, and is not drawn again while another task works', async t => {
  const agent = await h.agent('codex'), other = await h.agent('claude-code');
  await agent.call('name_session', { name: 'Two hundred steps' });
  const taskId = (await h.api('/api/tasks?limit=50')).body.tasks.find((task: { name: string }) => task.name === 'Two hundred steps').id as string;
  const step = (title: string) => h.runtime.audit.record({ action: 'click', status: 'success', actor: { agent: 'codex', source: 'mcp-client', transport: 'mcp-session', taskId }, after: { url: `${h.base}/work`, title } });
  for (let n = 1; n <= 200; n++) step(`Step ${n}`);
  const page = await browser.newPage(), asked: string[] = [];
  t.after(() => page.close());
  page.on('request', request => { const url = new URL(request.url()); if (url.pathname === `/api/tasks/${taskId}`) asked.push(url.search); });
  await page.goto(`${h.waymark}/#/history/${taskId}`);
  const steps = page.locator('.tl .step'), more = page.locator('[data-act=all-steps]');
  await more.waitFor();
  assert.equal(await steps.count(), 150);
  const total = Number(/\d+/.exec(await page.locator('h2:has(+ .tl) small').innerText())?.[0]);
  assert.ok(total >= 200);
  assert.match(await more.innerText(), new RegExp(`\\b${total - 150}\\b`));
  assert.ok(asked.length && asked.every(query => query === '?timeline=0&steps=150'), asked.join(' '));

  // Somebody else works: the page is asked for again and stays as it is.
  await page.evaluate("document.querySelector('.tl').dataset.mine = 'yes'");
  const before = asked.length;
  await other.call('name_session', { name: 'Works beside it' });
  for (let n = 0; n < 6; n++) { await other.call('tabs', { action: 'list' }); await wait(200); }
  await wait(600);
  assert.ok(asked.length > before);
  assert.equal(await page.locator('.tl').getAttribute('data-mine'), 'yes');

  await more.click();
  await more.waitFor({ state: 'detached' });
  assert.equal(await steps.count(), total);
  assert.equal(asked.at(-1), '?timeline=0');
  // What the task does next is on the page, and the older steps stay.
  step('One more');
  await agent.call('name_session', { name: 'Two hundred steps and one' });
  await page.waitForFunction(count => document.querySelectorAll('.tl .step').length > count, total);
  assert.equal(await more.count(), 0);
});
