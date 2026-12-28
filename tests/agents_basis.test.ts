// The Agent manager's step details show the basis snapshot the ledger recorded: its id and the SHA-256 stored with
// the step (basisSnapshotHash), taken from the event as it is, never recomputed or made up in the page.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync('src/app/shell/agents.js', 'utf8');
const esc = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
const D = { snapshotId: 'Snapshot ID' };

function basisBlock(): (e: Record<string, unknown>, esc: (v: unknown) => string, D: Record<string, string>) => string {
  const line = source.split(/\r?\n/).find(text => text.trim().startsWith('const basisBlock = '));
  assert.ok(line, 'agents.js defines basisBlock');
  return new Function(`${line!.trim()}\nreturn basisBlock;`)();
}

test('a step with a basis shows the snapshot id and the stored SHA-256, escaped and monospaced', () => {
  const hash = 'a'.repeat(32) + '0123456789abcdef'.repeat(2);
  const html = basisBlock()({ basisSnapshotId: 'snap-1', basisSnapshotHash: hash }, esc, D);
  assert.match(html, /<dt>Snapshot ID<\/dt><dd[^>]*>snap-1<\/dd>/);
  assert.match(html, new RegExp(`<dt>SHA-256</dt><dd class="sha256" style="[^"]*monospace;word-break:break-all">${hash}</dd>`));
  const hostile = basisBlock()({ basisSnapshotId: '<img src=x>', basisSnapshotHash: '<b>' }, esc, D);
  assert.equal(hostile.includes('<img'), false);
  assert.equal(hostile.includes('<b>'), false);
});

test('a step without a basis shows no hash row and invents none', () => {
  assert.equal(basisBlock()({}, esc, D), '');
  const idOnly = basisBlock()({ basisSnapshotId: 'snap-2' }, esc, D);
  assert.match(idOnly, /snap-2/);
  assert.equal(idOnly.includes('SHA-256'), false);
});

test('fillMore puts the basis under the snapshot heading and the page computes no hash itself', () => {
  assert.doesNotThrow(() => new Function(source));
  assert.match(source, /<b>\$\{D\.snapshot\}<\/b>\$\{basisBlock\(e, esc, D\)\}/);
  // The page's words come from the language catalogs (#122): the key is the Chinese text, English is in en.json.
  assert.match(source, /snapshotId: t\('快照 ID'\)/);
  assert.equal(JSON.parse(readFileSync('src/app/shell/i18n/en.json', 'utf8'))['快照 ID'], 'Snapshot ID');
  assert.doesNotMatch(source, /crypto\.subtle|\.digest\(|sha256\(/i);
});
