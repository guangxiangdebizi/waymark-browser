import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { emulatesFocus } from '../src/browser/input/focusEmulation.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { freeLoopbackPort } from './fixtures/freePort.js';
import type { AppConfig } from '../src/types.js';
import { externalTabs, refuseFocusEmulation, type ExternalTab } from './fixtures/externalTabs.js';

// Issue #182 on a real Chromium that Waymark started as an external engine, through its DevTools proxy.
let env: Awaited<ReturnType<typeof externalTabs>>;
const quick = (config: AppConfig) => {
  // As in the product: a new window needs a moment to arrive, more so on a busy machine.
  config.browser.settleMs = 250;
  config.browser.inputRules = [{ origin: '*', tier: 'standard_web' }]; // the time of human input is what is measured
  config.browser.typing = { ...config.browser.typing, typoChance: 0, thinkPauseChance: 0 } as typeof config.browser.typing;
  config.browser.pacing = { ...config.browser.pacing, reactionMs: { fill: 0, click: 0 }, reactionSpread: 0, readPerLineMs: 0, readCapMs: 0 } as typeof config.browser.pacing;
};
before(async () => { env = await externalTabs({ tune: quick }); });
after(async () => { await env?.close(); });

const fill = (tab: ExternalTab, value: string) => tab.act({ kind: 'fill', selector: '#box', value });
const text = (i: number) => `tab ${i} writes ${'abcdefghij'[i].repeat(5)}`;
async function timed<T>(work: () => Promise<T>): Promise<{ ms: number; result: T }> { const from = performance.now(), result = await work(); return { ms: performance.now() - from, result }; }

test('#182: ten external tabs are typed into at once, each gets its own text, in about the time of one', async () => {
  const tabs: ExternalTab[] = [];
  for (let i = 0; i < 10; i++) tabs.push(await env.open(`t${i}`));
  const alone = await timed(() => fill(tabs[0], text(0)));
  for (const tab of tabs) await tab.noticed();
  const all = await timed(() => Promise.all(tabs.map((tab, i) => fill(tab, text(i)))));
  assert.deepEqual(await Promise.all(tabs.map(tab => tab.value())), tabs.map((_, i) => text(i)));
  assert.ok(all.ms < alone.ms * 3, `ten took ${Math.round(all.ms)} ms, one alone ${Math.round(alone.ms)} ms`);
  const times = await Promise.all(tabs.map(tab => tab.typed()));
  assert.ok(Math.max(...times.slice(1).map(([first]) => first)) < Math.min(...times.map(([, last]) => last)), 'all ten were being typed into at the same moment');
  assert.deepEqual(tabs.map(tab => tab.fronts), tabs.map(() => 0), 'no tab was brought to the front');
  assert.deepEqual(all.result.map(reply => reply.inputLock), tabs.map(() => undefined), 'nobody waited');
  for (const tab of tabs) assert.deepEqual(await tab.noticed(), { focused: true, visibility: 'visible', events: [] });
});

test('#182: without focus emulation the tabs take turns in front, the texts are right, and reply and ledger say so', async () => {
  const tabs = [await env.open('f0'), await env.open('f1'), await env.open('f2')];
  for (const tab of tabs) refuseFocusEmulation(tab.page);
  const other = await env.open('f3');
  const replies = await Promise.all([...tabs, other].map((tab, i) => fill(tab, text(i))));
  assert.deepEqual(await Promise.all([...tabs, other].map(tab => tab.value())), [0, 1, 2, 3].map(text));
  const times = (await Promise.all(tabs.map(tab => tab.typed()))).sort((a, b) => a[0] - b[0]);
  assert.ok(times[0][1] <= times[1][0] && times[1][1] <= times[2][0], 'one after the other');
  assert.deepEqual(tabs.map(tab => tab.fronts), [1, 1, 1]);
  assert.deepEqual(tabs.map(tab => tab.ledgerLock()?.lanes), Array(3).fill('tab+focus'));
  const waits = replies.slice(0, 3).map(reply => reply.inputLock?.waitedMs?.focus ?? 0).sort((a, b) => a - b);
  assert.ok(waits[0] === 0 && waits[1] > 100 && waits[2] > waits[1] + 100, `waited ${waits.join(', ')} ms`);
  assert.deepEqual([other.fronts, replies[3].inputLock, other.ledgerLock()], [0, undefined, undefined], 'the tab that has it waits for none of them');
});

test('#182: a popup goes to the tab that opened it while others act', async () => {
  const tabs = [await env.open('p0'), await env.open('p1'), await env.open('p2')];
  const replies = await Promise.all(tabs.map(tab => tab.act({ kind: 'click', selector: '#popup' })));
  assert.deepEqual(replies.map(reply => (reply.opened ?? []).map(tab => new URL(tab.url).pathname)), [['/popup/p0'], ['/popup/p1'], ['/popup/p2']]);
});

test('#182: tabs of the server mode, whose browser Playwright starts itself, are typed into at once too', async t => {
  const server = await externalTabs({ tune: config => { quick(config); config.browser.engine = 'chromium'; } });
  t.after(() => server.close());
  const tabs = [await server.open('s0'), await server.open('s1'), await server.open('s2')];
  assert.equal(server.runtime.externalEngine(tabs[0].page), undefined);
  const replies = await Promise.all(tabs.map((tab, i) => fill(tab, text(i))));
  assert.deepEqual(await Promise.all(tabs.map(tab => tab.value())), [0, 1, 2].map(text));
  const times = await Promise.all(tabs.map(tab => tab.typed()));
  assert.ok(Math.max(...times.map(([first]) => first)) < Math.min(...times.map(([, last]) => last)), 'all three at the same moment');
  assert.deepEqual([tabs.map(tab => tab.fronts), replies.map(reply => reply.inputLock)], [[0, 0, 0], [undefined, undefined, undefined]]);
});

test('#182: the held session keeps a background page focused through reloads, other sites and other DevTools sessions', async () => {
  const port = await freeLoopbackPort();
  const host = await chromium.launch({ executablePath: resolveBrowserExecutable('auto'), headless: true, args: ['--no-sandbox', `--remote-debugging-port=${port}`] });
  try {
    // noDefaults: without the emulation Playwright turns on by itself, which would hide what the held session does.
    const context = (await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { isLocal: true, noDefaults: true })).contexts()[0];
    const page = await context.newPage(), front = await context.newPage();
    const state = () => page.evaluate('[document.hasFocus(), document.visibilityState]');
    await front.bringToFront();
    assert.deepEqual(await state(), [false, 'hidden'], 'a background tab as it is');
    assert.equal(await emulatesFocus(page), true);
    assert.deepEqual(await state(), [true, 'visible']);
    await page.goto('data:text/html,<title>one</title>');
    await page.reload();
    await page.goto('about:blank');
    const short = await context.newCDPSession(page);
    // Its end is what matters here; a busy machine may have no picture to give.
    await short.send('Page.captureScreenshot').catch(() => undefined);
    await short.detach();
    await front.bringToFront();
    assert.deepEqual(await state(), [true, 'visible']);
  } finally { await host.close(); }
});
