// node --expose-gc --import tsx benchmarks/infra/page-snapshot.ts [path to another checkout]
// Measures Node-side snapshot work only, excluding capture, IPC, browser memory and audit I/O.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { SnapshotParts } from '../../src/browser/perception/snapshotView.js';

const source = resolve(process.argv[2] ?? '.', 'src/browser/perception');
const { compareSnapshotLines } = await import(pathToFileURL(resolve(source, 'snapshotDiff.ts')).href) as typeof import('../../src/browser/perception/snapshotDiff.js');
const { fullText, viewOf } = await import(pathToFileURL(resolve(source, 'snapshotView.ts')).href) as typeof import('../../src/browser/perception/snapshotView.js');
const lines = Array.from({ length: 2500 }, (_, i) => {
  const ref = 'e' + (i + 1), line = '[ref=' + ref + '] button "Show details for item ' + i + '"';
  return { ref, role: 'button', line, stored: line, dialog: false, onScreen: i < 20, fresh: i % 11 === 0 };
});
const parts: SnapshotParts = {
  head: ['Page: Products', 'URL: https://example.org/', 'Snapshot: one', ''],
  parts: [{ label: 'the page', heading: ['h1: All items', ''], lines }]
};
const before = { document: 'doc', text: fullText(parts) };
parts.head[2] = 'Snapshot: two';
const same = { document: 'doc', text: fullText(parts) };
const changed = { document: 'doc', text: same.text.replace('item 2499', 'item 2499 (new)') };
const compare = (after: typeof before) => compareSnapshotLines(before, after);
const page = () => viewOf('two', parts, { maxElements: 40, budget: 8000 });
assert.deepEqual(compare(same), { added: [], changed: [], removed: [] });
assert.deepEqual(compare(changed), { added: [], changed: [lines.at(-1)!.line.replace('2499', '2499 (new)')], removed: [] });
assert.equal(page().left?.rest, 'two@40');
assert.equal(page().refs.size, 40);

function sample(run: () => unknown) {
  for (let i = 0; i < 15; i++) run();
  const samples = [], cpu = [];
  for (let round = 0; round < 7; round++) {
    global.gc?.();
    const usage = process.cpuUsage(), start = performance.now();
    for (let i = 0; i < 40; i++) run();
    samples.push((performance.now() - start) / 40);
    const { user, system } = process.cpuUsage(usage);
    cpu.push((user + system) / 40_000);
  }
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[3];
  return { medianMs: median(samples), medianCpuMs: median(cpu), batchMeansMs: samples, batchCpuMeansMs: cpu };
}
console.log(JSON.stringify({
  node: process.version, controls: lines.length, chars: before.text.length,
  unchanged: sample(() => compare(same)), oneChange: sample(() => compare(changed)), limitedView: sample(page)
}, null, 2));
