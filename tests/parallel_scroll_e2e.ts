// Tabs of one Chrome window that several agents use at once: each scrolls and draws as if it were the one in front (#248).
//   npm run test:parallel-scroll        about 20 seconds, headless, installed Chrome, Edge or Chromium
// Chrome draws only the front tab of a window. Without the capture of BackgroundPainting.ts, a tab behind it gets one
// frame a second and a turn of the wheel is answered after two seconds; a list of 240 rows then never came to its end.
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { externalTabs, type ExternalTab } from './fixtures/externalTabs.js';

const TABS = 4, SCROLLS = 4;
const env = await externalTabs({ browserPath: process.env.WAYMARK_E2E_BROWSER?.trim() || undefined });
const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
/** Looked at from outside: a call of Waymark on the tab would be another use of it. */
const frames = async (tab: ExternalTab) => { const from = await tab.page.evaluate(() => (window as any).frames_ as number); await sleep(1500); return (await tab.page.evaluate(() => (window as any).frames_ as number) - from) / 1.5; };

try {
  const tabs: ExternalTab[] = [];
  for (let i = 0; i < TABS; i++) {
    const tab = await env.open(`tab${i}`); tabs.push(tab);
    await tab.page.evaluate(`document.body.style.height = '30000px'; window.frames_ = 0; (function move() { window.frames_++; requestAnimationFrame(move); })()`);
  }
  const times: number[] = [];
  await Promise.all(tabs.map(async tab => { for (let i = 0; i < SCROLLS; i++) { const from = performance.now(); await tab.act({ kind: 'scroll', dy: 500 }); times.push(performance.now() - from); } }));
  const places = await Promise.all(tabs.map(tab => tab.page.evaluate(() => Math.round(scrollY)))), rates = await Promise.all(tabs.map(frames));
  console.log(`${TABS} tabs, ${SCROLLS} scrolls each: median ${Math.round(median(times))} ms, longest ${Math.round(Math.max(...times))} ms; scrolled to ${places.join(', ')} px; frames a second ${rates.map(rate => Math.round(rate)).join(', ')}`);
  assert.deepEqual(places, tabs.map(() => 500 * SCROLLS), 'every scroll arrived in its own tab');
  assert.ok(rates.every(rate => rate > 20), `every used tab draws: ${rates.map(Math.round).join(', ')}`);
  assert.ok(Math.max(...times) < 5000, `no scroll waited for another tab: ${times.map(Math.round).join(', ')}`);
  console.log('PARALLEL SCROLL E2E PASS');
} finally { await env.close(); }
