import assert from 'node:assert/strict';
import * as fsSync from 'node:fs';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  atomicRename, atomicRenameSync, atomicWriteFile, atomicWriteFileSync, atomicWriteMetrics, isRetryableRenameError,
  replaceDisplacing, replaceDisplacingSync, RETRYABLE_FS_CODES, type AtomicFsOps
} from '../src/core/atomicWrite.js';
import { identifyTaskClient, TaskStore } from '../src/tasks/TaskStore.js';
// @ts-expect-error: a plain ES module script without type declarations
import { scanSource, scanTree } from '../scripts/check-arch-gates.mjs';
import { removeDir } from './fixtures/removeDir.js';

// Issue #12: one atomic-write utility for every state file, safe under Windows sharing violations.

const temp = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-atomic-'));
  t.after(() => removeDir(dir));
  return dir;
};
const lock = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
const leftovers = (dir: string) => readdirSync(dir).filter(name => name.endsWith('.tmp'));

test('only EPERM, EACCES and EBUSY are retried', () => {
  assert.deepEqual([...RETRYABLE_FS_CODES].sort(), ['EACCES', 'EBUSY', 'EPERM']);
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) assert.equal(isRetryableRenameError(lock(code)), true);
  for (const code of ['ENOENT', 'EXDEV', 'EISDIR', undefined]) assert.equal(isRetryableRenameError(code ? lock(code) : new Error('x')), false);
});

test('what is written last, at once, is not replaced by an older write that was still under way', async t => {
  const file = join(temp(t), 'tabs.json');
  let go!: () => void;
  const drive = new Promise<void>(resolve => { go = resolve; });
  const slow: AtomicFsOps = { mkdir, rename, unlink, open: async (path, flags, mode) => { await drive; return open(path, flags, mode); } };
  const older = atomicWriteFile(file, 'older', { fsOps: slow }), queued = atomicWriteFile(file, 'queued behind it', { fsOps: slow });
  atomicWriteFileSync(file, 'last, on the way out');
  go();
  await Promise.all([older, queued]);
  assert.equal(readFileSync(file, 'utf8'), 'last, on the way out');
  assert.deepEqual(leftovers(join(file, '..')), []);
  const again = atomicWriteFile(file, 'older', { fsOps: slow });
  atomicWriteFileSync(file, 'at once');
  await Promise.all([again, atomicWriteFile(file, 'newer than both')]);
  assert.equal(readFileSync(file, 'utf8'), 'newer than both');
});

test('50 concurrent saves of one task, with a reader holding the file open: no error, coalesced, the 50th wins', async t => {
  const dir = temp(t);
  const store = new TaskStore(dir);
  const task = store.connect('session', identifyTaskClient({ name: 'codex' }), true);
  await store.flush();
  const file = join(dir, `${task.id}.json`);
  const reader = openSync(file, 'r');
  try {
    const before = atomicWriteMetrics.cycles;
    const saves: Array<Promise<void>> = [];
    for (let i = 1; i <= 50; i++) {
      task.currentStep = `step ${i}`;
      if (i % 2) store.save(task); else saves.push(store.saveAsync(task));
    }
    // Read-your-writes before the disk has caught up: a second store over the folder sees the newest save.
    assert.equal(new TaskStore(dir).get(task.id)?.currentStep, 'step 50');
    await Promise.all(saves);
    await store.flush();
    const cycles = atomicWriteMetrics.cycles - before;
    assert.ok(cycles >= 1 && cycles < 50, `${cycles} write cycles for 50 saves`);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).task.currentStep, 'step 50');
    const buffer = Buffer.alloc(16);
    assert.ok(readSync(reader, buffer, 0, 16, 0) > 0, 'the open handle still reads (the old inode on POSIX)');
  } finally { closeSync(reader); }
  assert.deepEqual(leftovers(dir), []);
});

test('simulated transient Windows locks (EPERM/EBUSY): retried with backoff, coalesced, final content is the last write', async t => {
  const dir = temp(t);
  const target = join(dir, 'state.json');
  let renames = 0, failures = 0;
  const fsOps: AtomicFsOps = {
    mkdir, open, unlink,
    rename: async (from, to) => {
      renames++;
      // Every rename fails twice (an antivirus scan, then the indexer) before it goes through.
      if (renames % 3 !== 0) { failures++; throw lock(renames % 2 ? 'EPERM' : 'EBUSY'); }
      await rename(from, to);
    }
  };
  const retriesBefore = atomicWriteMetrics.retries, cyclesBefore = atomicWriteMetrics.cycles;
  const writes = Array.from({ length: 50 }, (_, i) => atomicWriteFile(target, JSON.stringify({ n: i + 1 }), { fsOps, baseDelayMs: 1 }));
  const results = await Promise.allSettled(writes);
  assert.deepEqual(results.filter(result => result.status === 'rejected'), [], 'zero exceptions');
  const cycles = atomicWriteMetrics.cycles - cyclesBefore;
  assert.ok(cycles < 50, `${cycles} cycles`);
  assert.equal(failures, cycles * 2);
  assert.equal(atomicWriteMetrics.retries - retriesBefore, failures);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), { n: 50 });
  assert.deepEqual(leftovers(dir), []);
});

test('a lock that never clears fails after maxRetries and leaves no temporary file; other errors are not retried', async t => {
  const dir = temp(t);
  const target = join(dir, 'locked.json');
  let attempts = 0;
  const stuck: AtomicFsOps = { mkdir, open, unlink, rename: async () => { attempts++; throw lock('EACCES'); } };
  await assert.rejects(atomicWriteFile(target, 'x', { fsOps: stuck, maxRetries: 3, baseDelayMs: 1 }), { code: 'EACCES' });
  assert.equal(attempts, 4);
  attempts = 0;
  const gone: AtomicFsOps = { mkdir, open, unlink, rename: async () => { attempts++; throw lock('EXDEV'); } };
  await assert.rejects(atomicWriteFile(target, 'x', { fsOps: gone }), { code: 'EXDEV' });
  assert.equal(attempts, 1);
  assert.equal(existsSync(target), false);
  assert.deepEqual(leftovers(dir), []);
});

test('synchronous writes and renames retry without spinning, and clean up after themselves', async t => {
  const dir = temp(t);
  const target = join(dir, 'nested', 'workspace.json');
  let calls = 0;
  const started = Date.now();
  const realSync = { mkdirSync: fsSync.mkdirSync, openSync: fsSync.openSync, writeFileSync: fsSync.writeFileSync, fsyncSync: fsSync.fsyncSync, closeSync: fsSync.closeSync, unlinkSync: fsSync.unlinkSync };
  atomicWriteFileSync(target, '{"v":1}', { baseDelayMs: 20, fsOps: { ...realSync, renameSync: (from, to) => { if (++calls <= 2) throw lock('EBUSY'); renameSync(from, to); } } });
  assert.ok(Date.now() - started >= 15, 'the backoff waited');
  assert.equal(readFileSync(target, 'utf8'), '{"v":1}');
  atomicWriteFileSync(target, '{"v":2}');
  assert.equal(readFileSync(target, 'utf8'), '{"v":2}');
  let moves = 0;
  atomicRenameSync(target, join(dir, 'moved.json'), { baseDelayMs: 1, fsOps: { renameSync: (from, to) => { if (++moves === 1) throw lock('EPERM'); renameSync(from, to); } } });
  assert.equal(readFileSync(join(dir, 'moved.json'), 'utf8'), '{"v":2}');
  await atomicRename(join(dir, 'moved.json'), join(dir, 'again.json'));
  assert.equal(existsSync(join(dir, 'again.json')), true);
  assert.deepEqual(leftovers(join(dir, 'nested')), []);

  // A reader holding the target open (libuv opens with FILE_SHARE_DELETE) does not block the replace, on NTFS too.
  const held = join(dir, 'held.json');
  atomicWriteFileSync(held, '{"v":"old"}');
  const reader = openSync(held, 'r');
  try {
    atomicWriteFileSync(held, '{"v":"new"}');
    const buffer = Buffer.alloc(32);
    assert.equal(buffer.toString('utf8', 0, readSync(reader, buffer, 0, 32, 0)), '{"v":"old"}', 'the open handle still reads the old bytes');
    assert.equal(readFileSync(held, 'utf8'), '{"v":"new"}');
  } finally { closeSync(reader); }
  assert.deepEqual(leftovers(dir), []);
});

test('Windows displacement (simulated NTFS): an open target is moved aside, replaced and unlinked; a failure puts it back', async t => {
  const dir = temp(t);
  const target = join(dir, 'held.json'), fresh = join(dir, 'held.json.new');
  // NTFS as uv_fs_rename sees it: replacing a file with an open handle is refused, renaming the open file itself is not
  // (FILE_SHARE_DELETE); `shareDelete: false` is Defender or the indexer, which refuses both.
  const ntfs = (options: { shareDelete?: boolean; refusePlace?: boolean } = {}) => {
    const open = new Set([target]);
    const check = (from: string, to: string) => {
      if (open.has(to) && existsSync(to)) throw lock('EPERM');
      if (open.has(from) && options.shareDelete === false) throw lock('EPERM');
      if (options.refusePlace && from === fresh) throw lock('EBUSY');
    };
    const moved = (from: string, to: string) => { if (open.delete(from)) open.add(to); };
    return {
      rename: async (from: string, to: string) => { check(from, to); await rename(from, to); moved(from, to); },
      unlink: (path: string) => unlink(path),
      renameSync: (from: string, to: string) => { check(from, to); renameSync(from, to); moved(from, to); },
      unlinkSync: (path: string) => fsSync.unlinkSync(path)
    };
  };
  const reset = () => { writeFileSync(target, 'old'); writeFileSync(fresh, 'new'); };

  reset();
  await replaceDisplacing(fresh, target, ntfs());
  assert.equal(readFileSync(target, 'utf8'), 'new');
  assert.deepEqual(readdirSync(dir), ['held.json'], 'the displaced file is unlinked');
  reset();
  replaceDisplacingSync(fresh, target, ntfs());
  assert.equal(readFileSync(target, 'utf8'), 'new');
  assert.deepEqual(readdirSync(dir), ['held.json']);

  // The new file cannot take the name after the old one moved aside: the old one goes back, the error is rethrown.
  reset();
  await assert.rejects(replaceDisplacing(fresh, target, ntfs({ refusePlace: true })), { code: 'EBUSY' });
  assert.equal(readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(readdirSync(dir).sort(), ['held.json', 'held.json.new']);
  assert.throws(() => replaceDisplacingSync(fresh, target, ntfs({ refusePlace: true })), { code: 'EBUSY' });
  assert.equal(readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(readdirSync(dir).sort(), ['held.json', 'held.json.new']);

  // A lock without FILE_SHARE_DELETE refuses the move aside too: a retryable code for the caller's backoff, nothing moved.
  await assert.rejects(replaceDisplacing(fresh, target, ntfs({ shareDelete: false })), { code: 'EPERM' });
  assert.equal(readFileSync(target, 'utf8'), 'old');
  assert.deepEqual(readdirSync(dir).sort(), ['held.json', 'held.json.new']);
});

test('TaskStore removes a pruned task even while its last save is still in flight', async t => {
  const dir = temp(t);
  let now = Date.parse('2026-12-01T00:00:00Z');
  const store = new TaskStore(dir, () => now);
  const task = store.connect('s', identifyTaskClient({ name: 'codex' }), true);
  store.disconnect('s', 0);
  assert.equal(store.get(task.id)?.status, 'done');
  now += 86_400_000;
  assert.equal(await store.prune(new Date(now).toISOString(), new Set()), 1);
  await store.flush();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(existsSync(join(dir, `${task.id}.json`)), false);
});

test('architecture gate: no fs rename outside src/core/atomicWrite.ts, however it is reached', () => {
  assert.deepEqual(scanTree('src'), []);
  const bad: Record<string, string> = {
    named: "import { renameSync } from 'node:fs';\nrenameSync('a', 'b');",
    aliased: "import { rename as move } from 'fs/promises';\nawait move('a', 'b');",
    namespace: "import * as fs from 'fs';\nfs.renameSync('a', 'b');",
    defaultPromises: "import fs from 'node:fs/promises';\nawait fs.rename('a', 'b');",
    nestedPromises: "import fs from 'fs';\nawait fs.promises.rename('a', 'b');",
    destructured: "import fs from 'node:fs';\nconst { renameSync } = fs;",
    promisesBinding: "import { promises } from 'node:fs';\nawait promises.rename('a', 'b');",
    reexport: "export { renameSync } from 'node:fs';",
    dynamic: "const fs = await import('node:fs');"
  };
  for (const [name, source] of Object.entries(bad)) {
    const violations = scanSource(`src/tasks/${name}.ts`, source);
    assert.ok(violations.length >= 1, `${name} must be rejected`);
    assert.equal(violations[0].rule, 'rename-only-in-atomic-write');
  }
  assert.deepEqual(scanSource('src/core/atomicWrite.ts', bad.named), [], 'the utility itself may rename');
  assert.deepEqual(scanSource('src/tasks/ok.ts', "import { readFileSync } from 'node:fs';\nclass S { rename() {} }\nnew S().rename();"), []);
});
