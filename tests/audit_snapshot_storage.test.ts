import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/audit/AuditLog.js';
import { removeDir } from './fixtures/removeDir.js';

test('snapshot readers see the same compact record before flush, after flush and after reopening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'waymark-snapshot-'));
  const audit = new AuditLog(root), other = new AuditLog(root);
  try {
    const line = '[ref=e1] button "保存"\n  two spaces  ';
    const record = audit.saveSnapshot({
      id: 'basis', pageId: 5, url: 'https://example.test', title: 'Test', text: line,
      refs: { e1: { ref: 'e1', snapshotId: 'basis', role: 'button', name: '保存', line, frame: 2 } }
    });
    const expected = structuredClone(record);
    record.refs.e1.name = 'changed by caller';
    const pending = other.storedSnapshot('basis')!;
    assert.deepEqual(pending, expected);
    pending.text = 'changed by reader';
    assert.deepEqual(audit.storedSnapshot('basis'), expected);
    await audit.flush();
    assert.equal(readFileSync(join(root, 'snapshots', 'basis.json'), 'utf8'), JSON.stringify(expected));
    writeFileSync(join(root, 'snapshots', 'legacy.json'), JSON.stringify({ ...expected, id: 'legacy' }, null, 2));
    const reopened = new AuditLog(root);
    assert.deepEqual(reopened.storedSnapshot('basis'), expected);
    assert.deepEqual(reopened.storedSnapshot('legacy'), { ...expected, id: 'legacy' });
  } finally { await audit.flush(); removeDir(root); }
});
