import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

type Paced = (() => void) & { now(): void };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** pace.js in a window of its own; `fire` sends that window an event. */
function windowWithPace() {
  const listeners = new Map<string, Array<() => void>>();
  const window = { addEventListener: (type: string, listener: () => void) => listeners.set(type, [...listeners.get(type) ?? [], listener]) } as { addEventListener: unknown; WaymarkPace?: { paced(draw: () => void): Paced } };
  vm.runInNewContext(readFileSync('src/app/shell/pace.js', 'utf8'), {
    window, performance, setTimeout, clearTimeout, requestAnimationFrame: (run: () => void) => setTimeout(run, 16), cancelAnimationFrame: clearTimeout
  });
  return { paced: window.WaymarkPace!.paced, fire: (type: string) => listeners.get(type)?.forEach(listener => listener()) };
}

test('#21 a storm of reports from agents leaves the window free: drawing takes a fifth of the time', async () => {
  const { paced } = windowWithPace();
  let draws = 0;
  // 40 ms is what the tab strip and the panel cost with thirty tabs.
  const draw = paced(() => { draws++; for (const from = performance.now(); performance.now() - from < 40;); });
  const storm = setInterval(draw, 2);
  await wait(3000);
  clearInterval(storm);
  assert.ok(draws >= 4, `drawn only ${draws} times`);
  assert.ok(draws * 40 < 3000 * 0.3, `${draws} draws of 40 ms in 3 s`);
  const before = draws;
  await wait(500);
  assert.ok(draws - before <= 1, 'the last report is drawn once, then nothing');
});

test('#21 what the person did is drawn at once, and nothing is replaced under a pressed button', async () => {
  const { paced, fire } = windowWithPace();
  let draws = 0;
  const draw = paced(() => { draws++; });
  draw.now();
  assert.equal(draws, 1);
  fire('pointerdown');
  draw();
  await wait(400);
  assert.equal(draws, 1);
  fire('pointerup');
  await wait(200);
  assert.equal(draws, 2);
});
