import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { compareSnapshotLines } from '../src/browser/perception/snapshotDiff.js';
import { searchLines } from '../src/browser/perception/searchLines.js';
import { validateFiles } from '../src/browser/media/Uploads.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { TaskStore } from '../src/tasks/TaskStore.js';
import { SkillStore } from '../src/tasks/skills.js';
import { searchHistory } from '../src/browser/history.js';
import { loadConfig } from '../src/config.js';
import { prepareUploadDirectory } from '../src/browser/media/uploadPaths.js';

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
    const config = loadConfig('server', { quiet: true, local: join(root, 'local.json') });
    config.settingsFile = join(root, 'settings.json');
    config.audit.directory = join(root, 'audit');
    config.browser.userDataDir = join(root, 'browser-private');
    const allowed = await prepareUploadDirectory(config);
    const where = join(allowed, 'one.txt');
    await writeFile(where, '123');
    config.uploads = { maxBytes: 5 };
    assert.deepEqual(await validateFiles([where], config), [{ path: await realpath(where), name: 'one.txt', bytes: 3 }]);
    await assert.rejects(validateFiles([where, where], config), /5-byte total/);
    await assert.rejects(validateFiles([allowed], config), /regular file/);
    await assert.rejects(validateFiles([join(allowed, 'missing')], config), error => error instanceof Error && !error.message.includes(root));
    assert.deepEqual(await validateFiles([], config), []);

    const outside = join(root, 'unshared');
    const protectedDir = config.browser.userDataDir;
    await Promise.all([outside, protectedDir, config.audit.directory, join(root, 'tasks'), join(root, 'config'), join(allowed, '.git')].map(dir => mkdir(dir)));
    const denied = [join(outside, 'one.txt'), join(protectedDir, 'one.txt'), join(root, 'audit', 'one.txt'),
      join(root, 'tasks', 'one.txt'), join(root, 'config', 'one.txt'), join(allowed, '.git', 'settings.txt'),
      join(allowed, 'fixture.PEM'), join(allowed, '.env.sample'), join(allowed, 'id_fixture')];
    await Promise.all(denied.map(file => writeFile(file, 'fixture')));
    const alias = join(allowed, 'folder-alias');
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const allowedAlias = join(allowed, 'shared-alias');
    const sub = join(allowed, 'sub');
    await mkdir(sub);
    await writeFile(join(sub, 'actual.txt'), 'ok');
    await symlink(sub, allowedAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const [entry] = await validateFiles([join(allowedAlias, 'actual.txt')], config);
    assert.equal(entry.path, await realpath(join(sub, 'actual.txt')));
    for (const path of [...denied, join(alias, 'one.txt')]) {
      await assert.rejects(validateFiles([path], config), (error: any) => error.code === 'UPLOAD_PATH_DENIED' &&
        !error.message.includes(path) && error.message.includes('uploads.allowedRoots') && error.data.allowedRoots.includes(allowed));
    }
    config.uploads.allowedRoots = [root];
    for (const path of denied.slice(1)) await assert.rejects(validateFiles([path], config), { code: 'UPLOAD_PATH_DENIED' });
    config.uploads.allowedRoots = [];
    await assert.rejects(validateFiles([where], config), { code: 'UPLOAD_PATH_DENIED' });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
});

test('upload roots and task policy load from local and runtime configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo2-settings-'));
  const local = join(root, 'local.json');
  const settingsFile = join(root, 'settings.json');
  const paths = { quiet: true, local };
  try {
    await writeFile(local, JSON.stringify({ settingsFile, uploads: { allowedRoots: [root], maxBytes: 5 }, tasks: { forbidCrossTask: true } }));
    const first = loadConfig('server', paths);
    assert.deepEqual(first.uploads, { allowedRoots: [root], maxBytes: 5 });
    assert.equal(first.taskSettings?.forbidCrossTask, true);
    await writeFile(settingsFile, JSON.stringify({ uploads: { maxBytes: 536870912 } }));
    assert.deepEqual(loadConfig('server', paths).uploads, { allowedRoots: [root], maxBytes: 536870912 });
    await writeFile(settingsFile, JSON.stringify({ uploads: { allowedRoots: [] }, tasks: { forbidCrossTask: false } }));
    const second = loadConfig('server', paths);
    assert.deepEqual(second.uploads, { allowedRoots: [], maxBytes: 5 });
    assert.equal(second.taskSettings?.forbidCrossTask, false);
    await writeFile(settingsFile, JSON.stringify({ uploads: { allowedRoots: [''] } }));
    assert.throws(() => loadConfig('server', paths), /uploads.allowedRoots/);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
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
    audit.record({ action: 'history.visit', status: 'info', actor: { agent: 'waymark', source: 'system', taskId: task.id }, after: { title: 'Example', url: origin } });
    audit.record({ action: 'history.visit', status: 'info', after: { title: 'Unowned visit', url: origin } });
    assert.equal((await searchHistory(audit, { query: 'EXAMPLE' }, task.id)).visits[0].url, origin);
    assert.equal((await searchHistory(audit, { scope: 'mine' }, task.id, true)).total, 1);
    assert.equal((await searchHistory(audit, {}, undefined)).total, 0);
    assert.equal((await searchHistory(audit, { scope: 'all' }, task.id)).total, 2);
    assert.equal((await searchHistory(audit, { since: '2099-01-01T00:00:00Z' }, task.id)).total, 0);
    await assert.rejects(searchHistory(audit, { scope: 'all' }, task.id, true), { code: 'TAB_OWNED_BY_OTHER_TASK' });
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
});
