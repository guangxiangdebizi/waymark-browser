import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compareSnapshotLines } from '../src/browser/perception/snapshotDiff.js';
import { searchLines } from '../src/browser/perception/searchLines.js';
import { validateFiles } from '../src/browser/media/Uploads.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { SkillStore } from '../src/tasks/skills.js';
import { searchHistory } from '../src/browser/history.js';

test('grep uses actual hit count, unique context, regex and case', async () => {
  const lines = await searchLines('head\nAAA\naaa\nfoot\nAAA', { pattern: '^a{3}$', regex: true, context: 1, limit: 2 });
  assert.equal(lines.total, 3);
  assert.deepEqual(lines.matches.map(line => [line.line, line.match]), [[1, false], [2, true], [3, true], [4, false]]);
  assert.equal((await searchLines('Ab\nab', { pattern: 'Ab', caseSensitive: true })).total, 1);
  await assert.rejects(searchLines('', { pattern: '[', regex: true }), { code: 'USAGE' });
  await assert.rejects(searchLines('a'.repeat(1000) + '!', { pattern: '^(a+)+$', regex: true }), { code: 'TIMEOUT' });
});

test('diff compares refs and duplicate heading lines without comparing capture IDs', () => {
  const before = { document: 'a', text: 'Page: title\nURL: test\nSnapshot: 1\nh1: hey\nh1: hey\n[ref=e1] old\n[ref=e2] gone' };
  const after = { document: 'a', text: 'Page: title\nURL: test\nSnapshot: 2\nh1: hey\n[ref=e1] new\n[ref=e3] new' };
  assert.deepEqual(compareSnapshotLines(before, after), { added: ['[ref=e3] new'], changed: ['[ref=e1] new'], removed: ['h1: hey', '[ref=e2] gone'] });
  assert.deepEqual(compareSnapshotLines(before, { ...after, document: 'b' }).changed, []);
});

test('upload validation bounds aggregate bytes and never includes paths in errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo2-upload-'));
  try {
    const where = join(root, 'one.txt');
    await writeFile(where, '123');
    assert.deepEqual(await validateFiles([where], 3), [{ path: where, name: 'one.txt', bytes: 3 }]);
    await assert.rejects(validateFiles([where, where], 5), /5-byte total/);
    await assert.rejects(validateFiles([root], 5), /regular file/);
    await assert.rejects(validateFiles([join(root, 'missing')], 5), error => error instanceof Error && !error.message.includes(root));
    assert.deepEqual(await validateFiles([], 1), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('skills use the task ledger, persist run counts and exclude raw input values and paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo2-skill-'));
  try {
    const audit = new AuditLog(join(root, 'audit'));
    const tasks = new TaskStore(join(root, 'tasks'));
    const task = tasks.connect('example', { kind: 'cli', label: 'CLI' });
    const origin = 'http://127.0.0.1:9200';
    audit.record({ action: 'fill', status: 'success', actor: { agent: 'cli', source: 'explicit', taskId: task.id },
      target: { value: 'test-secret' }, after: { title: 'do not copy', url: origin + '/private?token=hidden' } });
    const store = new SkillStore(join(root, 'skills'), audit);
    const input = { name: 'sample', description: 'A reusable task', notes: ['Review first'] };
    const saved = await store.save(task, input);
    assert.deepEqual(saved.sites, [origin]);
    assert.match(saved.markdown!, /Fill the form/);
    assert.doesNotMatch(saved.markdown!, /test-secret|do not copy|private|hidden/);
    await assert.rejects(store.save(task, input), { code: 'USAGE' });
    await assert.rejects(store.save(task, { ...input, name: '../escape' }));
    assert.equal(store.markRun('sample').runs, 1);
    assert.equal(new SkillStore(join(root, 'skills'), audit).list()[0].runs, 1);
    audit.record({ action: 'history.visit', status: 'info', after: { title: 'Example', url: origin } });
    assert.equal((await searchHistory(audit, { query: 'EXAMPLE' })).visits[0].url, origin);
    assert.equal((await searchHistory(audit, { since: '2099-01-01T00:00:00Z' })).total, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
