// Input on many tabs of an external Chrome or Edge at once (issue #182), headless or in a window, in under a minute:
//   npx tsx tests/external_lanes_e2e.ts
// WAYMARK_E2E_BROWSER  the browser to run; left out: the installed Chrome, Edge or Chromium
// WAYMARK_E2E_HEADED   1 shows its window; the system clipboard is then used too, and gets its text back
// WAYMARK_E2E_PAUSE    seconds to wait before the typing starts, to click into another program and type there meanwhile
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import type { ClipboardCapability } from '../src/capabilities/ClipboardProvider.js';
import { pasteOnce } from '../src/capabilities/pasteInsertion.js';
import { SystemClipboardProvider } from '../src/capabilities/SystemClipboardProvider.js';
import { primaryModifier } from '../src/platform.js';
import { externalTabs, refuseFocusEmulation, type ExternalTab } from './fixtures/externalTabs.js';

const headed = /^(1|true)$/i.test(process.env.WAYMARK_E2E_HEADED ?? ''), pause = Number(process.env.WAYMARK_E2E_PAUSE ?? 0);
const TABS = 10;

/**
 * The clipboard as the browser sees it. A headless browser keeps one of its own, so there the text gets into it the way
 * a person would copy it, in a page set aside for that. Both are one clipboard for all tabs.
 */
let desk: Page | undefined;
const headlessClipboard: ClipboardCapability = {
  manifest: { id: 'test.clipboard.headless', version: '1.0.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description: 'The clipboard of a headless browser' },
  async invoke({ page, text }) { await this.write(text); await pasteOnce(page, text, 400, () => page.keyboard.press(`${primaryModifier()}+V`)); },
  read: () => '',
  async write(text) {
    await desk!.evaluate(value => { document.body.innerHTML = '<textarea></textarea>'; const area = document.querySelector('textarea')!; area.value = value; area.focus(); area.select(); }, text);
    await desk!.keyboard.press(`${primaryModifier()}+C`);
  },
  clear: () => undefined
};
const system = new SystemClipboardProvider(400), clipboard = headed ? system : headlessClipboard;

const started = performance.now();
const saved = headed ? await system.read().catch(() => '') : '';
const env = await externalTabs({ headed, browserPath: process.env.WAYMARK_E2E_BROWSER?.trim() || undefined, ...(headed ? {} : { clipboard }) });
if (headed) env.runtime.setClipboardProvider(system.manifest.id);
const fill = (tab: ExternalTab, value: string) => tab.act({ kind: 'fill', selector: '#box', value });
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
async function timed<T>(work: () => Promise<T>) { const from = performance.now(), result = await work(); return { ms: performance.now() - from, result }; }

try {
  const tabs: ExternalTab[] = [];
  for (let i = 0; i < TABS; i++) tabs.push(await env.open(`tab${i}`));
  const browser = tabs[0].page.context().browser();
  console.log(`${env.runtime.externalEngine(tabs[0].page)} ${browser?.version() ?? ''}, ${headed ? 'with a window' : 'headless'}, ${process.platform}`);
  if (pause) { console.log(`Typing starts in ${pause} s: click into another program and type there until this script is done.`); await sleep(pause * 1000); }

  const texts = tabs.map((_, i) => `Tab ${i}: ${'abcdefghij'[i].repeat(4)}`);
  const alone = await timed(() => fill(tabs[0], texts[0]));
  for (const tab of tabs) await tab.noticed();
  const each: number[] = [];
  const all = await timed(() => Promise.all(tabs.map(async (tab, i) => { const own = await timed(() => fill(tab, texts[i])); each.push(own.ms); return own.result; })));
  assert.deepEqual(await Promise.all(tabs.map(tab => tab.value())), texts);
  // One after the other they would take ten times one; how long a single text takes varies, as with a person.
  assert.ok(all.ms < alone.ms * 5, `ten tabs took ${seconds(all.ms)}, one alone ${seconds(alone.ms)}`);
  assert.deepEqual(all.result.map(reply => reply.inputLock), tabs.map(() => undefined));
  console.log(`1. ${TABS} tabs typed into at once, all texts right: ${seconds(all.ms)} (slowest ${seconds(Math.max(...each))}, one alone ${seconds(alone.ms)}, all acts added up ${seconds(each.reduce((sum, ms) => sum + ms, 0))})`);

  const noticed = await Promise.all(tabs.map(tab => tab.noticed()));
  assert.deepEqual(tabs.map(tab => tab.fronts), tabs.map(() => 0));
  for (const [i, tab] of noticed.entries()) assert.deepEqual(tab, { focused: true, visibility: 'visible', events: [] }, `tab ${i}`);
  console.log('2. no tab was brought to the front; every page: hasFocus true, visible, no focus, blur or visibilitychange event');

  const clicks = await Promise.all(tabs.slice(0, 3).map(tab => tab.act({ kind: 'click', selector: '#popup' })));
  assert.deepEqual(clicks.map(reply => (reply.opened ?? []).map(tab => new URL(tab.url).pathname)), [0, 1, 2].map(i => [`/popup/tab${i}`]));
  console.log('3. three popups opened at once went to the tabs that opened them');

  if (!headed) desk = await tabs[0].page.context().newPage();
  const pasting = tabs.slice(0, 5), pasted = pasting.map((_, i) => `pasted into ${i}`);
  for (const tab of pasting) { await tab.page.evaluate("document.getElementById('box').value = ''"); await env.runtime.snapshot(tab.id); }
  const pastes = await Promise.all(pasting.map((tab, i) => tab.act({ kind: 'paste', ref: 'e1', value: pasted[i] })));
  assert.deepEqual(await Promise.all(pasting.map(tab => tab.value())), pasted);
  assert.ok(pasting.every(tab => tab.ledgerLock()?.lanes === 'tab+clipboard'));
  const waits = pastes.map(reply => reply.inputLock?.waitedMs?.clipboard ?? 0).sort((a, b) => a - b);
  assert.ok(waits[0] === 0 && waits[4] > waits[1], `waited ${waits.join(', ')} ms`);
  console.log(`4. five pastes through one clipboard took turns and did not mix; they waited ${waits.join(', ')} ms`);

  const refused = [await env.open('plain0'), await env.open('plain1'), await env.open('plain2')], short = ['first', 'second', 'third'];
  for (const tab of refused) refuseFocusEmulation(tab.page);
  await Promise.all(refused.map((tab, i) => fill(tab, short[i])));
  assert.deepEqual(await Promise.all(refused.map(tab => tab.value())), short);
  assert.deepEqual(refused.map(tab => [tab.fronts, tab.ledgerLock()?.lanes]), refused.map(() => [1, 'tab+focus']));
  const times = (await Promise.all(refused.map(tab => tab.typed()))).sort((a, b) => a[0] - b[0]);
  assert.ok(times[0][1] <= times[1][0] && times[1][1] <= times[2][0], 'one after the other');
  console.log('5. three tabs without focus emulation were typed into one after the other, all texts right');
  console.log(`EXTERNAL LANES E2E PASS in ${seconds(performance.now() - started)}`);
} finally {
  await env.close();
  if (saved) await system.write(saved).catch(() => undefined);
}
