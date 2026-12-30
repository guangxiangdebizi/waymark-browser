/** node --import tsx benchmarks/first-snapshot/bench.ts [pairs] [settleMs] */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import type { Locator, Page } from 'playwright-core';
import { framePool } from '../../src/browser/protocol/framePool.js';
import { perceptionHarness, refLines } from '../../tests/fixtures/perception.js';

const rounds = Number(process.argv[2] ?? 20), settleMs = Number(process.argv[3] ?? 250);
assert.ok(Number.isInteger(rounds) && rounds > 0 && Number.isFinite(settleMs) && settleMs >= 0);
const controls = Array.from({ length: 32 }, (_, i) => `<button>Open item ${i}</button>`).join('');
const h = await perceptionHarness(({ url }) => ({
  html: `<title>${url}</title><script>document.title += " ready"</script><main>${controls}</main>`
}), config => { config.browser.settleMs = settleMs; config.network = { ...config.network!, checkEgress: false }; });

function median(samples: number[]) {
  const sorted = samples.slice().sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

const prepare = framePool.prepareMainFrame;
try {
  const observed = await h.open('/start'), unread = await h.open('/other');
  const samples: Record<'cold' | 'warm', Array<Record<string, number>>> = { cold: [], warm: [] };
  const browser = observed.page.context().browser()?.version();
  // Interleave control and treatment on the same pages, including on a busy machine. In
  // control rounds only, omit both preparatory calls. All real snapshot calls stay intact.
  const prepared = { cold: 0, warm: 0 };
  const modeOf = (page: Page) => new URL(page.url()).searchParams.get('mode');
  framePool.prepareMainFrame = async page => {
    if (modeOf(page) !== 'cold') await prepare.call(framePool, page);
  };
  function instrument(page: Page) {
    const locate = page.locator.bind(page);
    page.locator = (selector, options) => {
      if (selector.endsWith('=prepare')) {
        const mode = modeOf(page);
        if (mode === 'cold' || mode === 'warm') prepared[mode]++;
        if (mode === 'cold') return { count: async () => 0 } as Locator;
      }
      return locate(selector, options);
    };
  }
  instrument(observed.page);
  instrument(unread.page);
  // One tab is inspected after every move. The other is only navigated. Alternate their order.
  async function navigate(id: number, path: string) {
    const start = performance.now();
    const result = await h.runtime.navigateAction(id, 'url', h.base + path) as { title: string };
    const end = performance.now();
    assert.equal(result.title, path + ' ready');
    return { start, end };
  }
  async function inspect(path: string) {
    const { id } = observed, { start, end } = await navigate(id, path);
    const first = await h.runtime.snapshot(id), middle = performance.now();
    const second = await h.runtime.snapshot(id), last = performance.now();
    assert.equal(first.title, path + ' ready');
    assert.equal(refLines(first.text).length, 32);
    assert.deepEqual(refLines(first.text), refLines(second.text));
    return { nav: end - start, first: middle - end, second: last - middle, toFirst: middle - start };
  }
  for (let i = -1; i < rounds; ++i) {
    const order = i % 2 ? ['warm', 'cold'] as const : ['cold', 'warm'] as const;
    for (const mode of order) {
      const path = '/items?round=' + i + '&mode=' + mode;
      const before = i % 2 ? await inspect(path) : undefined;
      const { start, end } = await navigate(unread.id, path);
      const row = { ...(before ?? await inspect(path)), unreadNav: end - start };
      if (i >= 0) samples[mode].push(row);
    }
  }
  const medians = (rows: Array<Record<string, number>>) =>
    Object.fromEntries(Object.keys(rows[0]).map(key => [key, median(rows.map(row => row[key]))]));
  const medianMs = { cold: medians(samples.cold), warm: medians(samples.warm) };
  console.log(JSON.stringify({ browser, settleMs, rounds, prepared, medianMs, samples }));
} finally {
  framePool.prepareMainFrame = prepare;
  await h.close();
}
