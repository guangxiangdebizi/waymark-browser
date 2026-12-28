import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { random } from '../challenge/seed.js';
import { devtools, until, type Instance } from './instance.js';
import type { Observation } from './stats.js';

export const SWITCH_LIMIT_MS = 10_000;

const now = 'performance.timeOrigin + performance.now()';
/** Clocks of two processes are a few ms apart. Of many asks the quickest says best by how much. */
async function ahead(evaluate: (expression: string) => Promise<number>, asks: number): Promise<number> {
  let best = { took: Infinity, offset: 0 };
  for (let i = 0; i < asks; i++) {
    const from = performance.now(), theirs = await evaluate(now), to = performance.now();
    if (to - from < best.took) best = { took: to - from, offset: theirs - (performance.timeOrigin + (from + to) / 2) };
  }
  return best.offset;
}

/**
 * Tab switches in the desktop window while agents work: from the window's own call to the first frame that the page
 * draws after its view was shown. A switch that shows nothing within ten seconds is a cut-off observation.
 */
export async function measureSwitches(instance: Instance, seed: string, running: () => boolean): Promise<{ shown: Observation[]; firstFrame: Observation[] }> {
  const port = await until(() => existsSync(instance.userData) && instance.devtoolsPort(), 'the DevTools port');
  const targets = () => fetch(`http://127.0.0.1:${port}/json/list`).then(reply => reply.json() as Promise<Array<{ url: string; webSocketDebuggerUrl: string }>>);
  const shell = await devtools((await until(async () => (await targets()).find(item => item.url.includes('agent-shell=1')), 'the window')).webSocketDebuggerUrl);
  await instance.inMain(`globalThis.__switch ??= (() => { const { View } = require('electron'), original = View.prototype.setVisible, shown = [];
    View.prototype.setVisible = function (visible) { const answer = original.call(this, visible); if (visible && this.webContents) shown.push([this.webContents.id, ${now}]); return answer; }; return { shown }; })(); 0`);
  // What the window shows for a tab: the page, or for a tab of an external Chrome the live view of it.
  const inView = <T>(id: number, expression: string) => instance.inMain<T>(`require('electron').webContents.fromId(${id})?.executeJavaScript(${JSON.stringify(expression)})`);
  const shellAhead = await ahead(expression => shell.eval(expression), 40), mainAhead = await ahead(expression => instance.inMain(expression), 40);
  const views = new Map<number, number>(), r = random(seed), result = { shown: [] as Observation[], firstFrame: [] as Observation[] };
  try {
    for (let last: number | undefined; running(); await sleep(600)) {
      const tabs = (await shell.eval<Array<{ id: number; url: string }>>('agentShell.list().then(list => list.map(({ id, url }) => ({ id, url })))')).filter(tab => tab.url.includes('/agent-') && tab.id !== last);
      if (!tabs.length) continue;
      const tab = r.pick(tabs);
      last = tab.id;
      if (!views.has(tab.id)) views.set(tab.id, await ahead(expression => inView(tab.id, expression), 15));
      await instance.inMain('__switch.shown.length = 0; 0');
      // The page notes its frames only for this switch.
      const drawn = inView<number[]>(tab.id, `new Promise(done => { const seen = [], end = performance.now() + ${SWITCH_LIMIT_MS}; (function tick() { seen.push(${now}); if (seen.length > 400 || performance.now() > end || window.__switched) { window.__switched = false; done(seen); } else requestAnimationFrame(tick); })(); })`).catch(() => undefined);
      const asked = await Promise.race([shell.eval<number>(`(async () => { const from = ${now}; await agentShell.activate(${tab.id}); return from; })()`).catch(() => undefined), sleep(SWITCH_LIMIT_MS, undefined)]);
      const from = asked === undefined ? undefined : asked - shellAhead;
      let shown: number | undefined;
      for (const end = Date.now() + SWITCH_LIMIT_MS; shown === undefined && from !== undefined && Date.now() < end; await sleep(15)) shown = await instance.inMain<number | null>(`__switch.shown.find(([id]) => id === ${tab.id})?.[1] ?? null`).then(at => at === null ? undefined : at - mainAhead, () => undefined);
      result.shown.push(from === undefined || shown === undefined ? { ms: SWITCH_LIMIT_MS, cut: true } : { ms: Math.max(0, shown - from) });
      if (from === undefined || shown === undefined) continue;
      await sleep(400);
      await inView(tab.id, 'window.__switched = true; 0').catch(() => undefined);
      // The page may go to another document meanwhile: its frames are gone with it, and nothing is known.
      const frame = (await Promise.race([drawn, sleep(SWITCH_LIMIT_MS, undefined)]))?.map(at => at - views.get(tab.id)!).find(at => at >= shown!);
      if (frame !== undefined) result.firstFrame.push({ ms: frame - from });
    }
  } finally { shell.close(); }
  return result;
}
