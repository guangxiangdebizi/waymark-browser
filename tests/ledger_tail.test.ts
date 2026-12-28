import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog, type AuditEvent } from '../src/audit/AuditLog.js';
import { LedgerWindow } from '../src/audit/ledgerRead.js';
import { removeDir } from './fixtures/removeDir.js';

function entry(n: number): AuditEvent {
  return { id: 'event-' + n, sequence: n, timestamp: '2020-01-01T00:00:00.000Z', session: 'local', action: 'read', status: 'success' };
}

test('a limited ledger window drops old payloads but remembers their ids across wraps', () => {
  const window = new LedgerWindow('', event => event.action === 'read', 3);
  for (let i = 1; i <= 8; i++) {
    window.push(entry(i));
    assert.ok(window.events.length <= 3);
  }
  window.push(entry(1)); // Duplicate of a row already discarded.
  window.push({ ...entry(9), action: 'click' });
  window.push(entry(9)); // The earlier, filtered row must not suppress this one.
  for (const i of [1, 7, 9]) {
    window.push({ ...entry(10 + i), action: 'trace.screenshot', detail: { eventId: 'event-' + i, file: i + '.jpg' } });
  }
  assert.deepEqual(window.events.map(e => [e.sequence, e.screenshot]), [[7, '7.jpg'], [8, undefined], [9, '9.jpg']]);
  window.push(entry(10));
  assert.deepEqual(window.events.map(e => e.sequence), [8, 9, 10]);
});

test('latest over multiple segments agrees with slicing the full ledger, including pending rows', async t => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-latest-'));
  const rows = Array.from({ length: 3600 }, (_, i) => JSON.stringify(entry(i + 1)) + '\n');
  writeFileSync(join(root, 'events.seg-1000-001.jsonl'), rows.slice(0, 2600).join(''));
  writeFileSync(join(root, 'events.jsonl'), rows.slice(2600).join('') + rows[0] + '{"torn"\n');
  const audit = new AuditLog(root, { flushIntervalMs: 60000 });
  t.after(async () => { await audit.flush(); removeDir(root); });
  audit.attachScreenshot(entry(2599), 'test-2599.jpg');
  audit.record({ action: 'read', status: 'success' });
  for (const filter of [undefined, (event: AuditEvent) => event.sequence % 2 !== 0]) {
    const expected = (await audit.read('', filter)).slice(-1200).reverse();
    assert.equal(expected.find(e => e.sequence === 2599)?.screenshot, 'test-2599.jpg');
    assert.deepEqual(await audit.latest(1200, filter), expected);
  }
});

test('visit streams each id once across files and pending rows, and also works entirely in memory', async t => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-visit-'));
  const rows = Array.from({ length: 1300 }, (_, i) => JSON.stringify(entry(i + 1)) + '\n');
  writeFileSync(join(root, 'events.seg-1000-001.jsonl'), rows.slice(0, 300).join(''));
  writeFileSync(join(root, 'events.jsonl'), 'bad line\n' + rows.slice(300).join('') + rows[0]);
  const audit = new AuditLog(root, { flushIntervalMs: 60000 });
  t.after(async () => { await audit.flush(); removeDir(root); });
  audit.attachScreenshot(entry(2), 'second.jpg');
  const pending = audit.record({ action: 'click', status: 'success' });
  const seen: AuditEvent[] = [];
  await audit.visit('', event => { seen.push(event); });
  assert.deepEqual(seen.map(e => e.sequence), [...Array.from({ length: 1300 }, (_, i) => i + 1), pending.sequence]);
  assert.equal(seen[1].screenshot, undefined, 'later screenshot links are not applied retrospectively');
  const recent: string[] = [];
  await audit.visit(pending.timestamp, event => { recent.push(event.id); });
  assert.deepEqual(recent, [pending.id]);
  const error = Object.assign(new Error('visitor failed'), { code: 'ENOENT' });
  await assert.rejects(audit.visit('', () => { throw error; }), error);
  await assert.rejects(audit.visit(pending.timestamp, () => { throw error; }), error);
});
