// node --expose-gc --import tsx scripts/bench-snapshot-history.ts
// Measure retained JS heap for the comparison history and the last 24 continuations together.
import assert from 'node:assert/strict';
import { SessionPerceptionCache } from '../src/browser/perception/snapshotDiff.js';
import { fullText, type SnapshotParts } from '../src/browser/perception/snapshotView.js';
import type { SnapshotResult } from '../src/core/options.js';

const captures = 128, controls = 1200, url = 'https://example.test/';
function capture(cache: SessionPerceptionCache, n: number) {
  const id = 'capture-' + n;
  const refs: SnapshotResult['refs'] = {};
  const lines = Array.from({ length: controls }, (_, i) => {
    const ref = 'e' + i, name = 'Open the item details for order number ' + i + ' in the list of pending orders';
    const line = `[ref=${ref}] button "${name}"`;
    refs[ref] = { ref, name, role: 'button', snapshotId: id, line };
    return { ref, role: 'button', line, stored: line, onScreen: i < 25, dialog: false };
  });
  const parts: SnapshotParts = { head: ['Page: Orders', 'URL: ' + url, 'Snapshot: ' + id], parts: [{ label: 'page', heading: [], lines }] };
  const text = fullText(parts), saved = { id, text, url, pageId: 1, title: 'Orders', refs, hash: id };
  const diff = cache.diffSnapshot('agent', 1, saved, { text, document: 'doc' }, 'last');
  assert.equal(diff.mode, n > 1 ? 'unchanged' : 'full');
  cache.keepParts('agent', 1, saved, parts);
  return text.length;
}

function heap() {
  if (!global.gc) throw new Error('Run with --expose-gc');
  global.gc();
  global.gc();
  return process.memoryUsage().heapUsed;
}

capture(new SessionPerceptionCache(), 1);
const before = heap(), cache = new SessionPerceptionCache();
let chars = 0;
for (let n = 1; n <= captures; n++) chars += capture(cache, n);
const retainedBytes = heap() - before;
assert.equal(cache.partsOf('agent', 1, 'capture-128')!.saved.id, 'capture-128');
assert.equal(cache.partsOf('agent', 1, 'capture-104'), undefined);
console.log(JSON.stringify({ captures, controls, chars, retainedBytes }));
