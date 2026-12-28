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
