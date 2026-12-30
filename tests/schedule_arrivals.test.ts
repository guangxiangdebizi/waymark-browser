import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { dueNow } from '../src/app/due.js';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { MOST_AT_ONCE } from '../src/schedules/arrivals.js';
import { takeStock } from '../src/schedules/folderWatch.js';
import { lookInto, notReady } from '../src/schedules/folderLook.js';
import { isPattern, patternOf } from '../src/schedules/patterns.js';
import type { RunTrigger } from '../src/schedules/trigger.js';
import { removeDir } from './fixtures/removeDir.js';
import { DAY, HOUR, MINUTE, plan, scheduleLab } from './fixtures/scheduleLab.js';

// A schedule that waits for files (`arrives`): which files count, when a set of them is complete, and what is never lost.
const START = Date.parse('2027-01-10T00:00:00Z'), SECOND = 1000;

test('patterns are read as a shell reads them, whatever the letters', () => {
  const fits = (pattern: string | undefined, ...names: string[]) => names.map(name => patternOf(pattern).fits(name));
  assert.deepEqual(fits(undefined, 'a.txt', 'a', '.hidden'), [true, true, false]);
  assert.deepEqual(fits('*.xlsx', 'a.xlsx', 'A.XLSX', 'a.xlsx.bak', 'axlsx', '.xlsx'), [true, true, false, false, false]);
  assert.deepEqual(fits('*.{jpg,png}', 'a.jpg', 'a.PNG', 'a.gif'), [true, true, false]);
  assert.deepEqual(fits('*.csv, report-??.txt；*.md', 'x.csv', 'report-12.txt', 'report-1.txt', 'x.md'), [true, true, false, true]);
  assert.deepEqual(fits('a+b (1).txt', 'a+b (1).txt', 'aab (1).txt'), [true, false]);
  assert.deepEqual([patternOf('**/*.csv').fits('x.csv', true), patternOf('*.csv').fits('x.csv', true), patternOf('**/*.csv').deep], [true, false, true]);
  assert.deepEqual(['*.csv', '**/*', '报表-*.xlsx', '', ' , ', 'a/b', '..\\x', '**/', 'a{b', '{a,b}'].map(isPattern), [true, true, true, false, false, false, false, false, false, true]);
});

test('a look leaves out what no program has finished and what nobody has put there', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-look-'));
  t.after(() => removeDir(dir));
  mkdirSync(join(dir, 'below')); mkdirSync(join(dir, '.git'));
  for (const name of ['a.csv', 'b.csv', 'b.csv.part', 'c.csv.crdownload', '~$a.xlsx', 'Thumbs.db', 'desktop.ini', '.secret', 'below/d.csv', '.git/e.csv']) writeFileSync(join(dir, name), name);
  symlinkSync(dir, join(dir, 'below', 'up'), 'junction');
  const names = (pattern?: string) => lookInto(dir, pattern).files!.map(([name]) => name);
  assert.deepEqual(names(), ['a.csv']);
  assert.deepEqual(names('**/*.csv'), ['a.csv', 'below/d.csv']);
  assert.deepEqual(names('*.part'), ['b.csv.part'], 'who names such an ending wants these files');
  const { digest } = lookInto(dir);
  assert.equal(lookInto(dir, undefined, digest).files, undefined, 'nothing has changed');
  assert.deepEqual(notReady(dir, ['a.csv', 'gone.csv']), ['gone.csv']);
  assert.throws(() => lookInto(join(dir, 'nowhere')), /ENOENT/);
});

function watching(t: Parameters<typeof scheduleLab>[0], work: (trigger: RunTrigger) => unknown = () => undefined, options?: { threads: boolean }) {
  const runs: string[][] = [], folder = mkdtempSync(join(tmpdir(), 'wm-inbox-'));
  const lab = scheduleLab(t, START, { take: trigger => { runs.push(trigger.files!.map(file => basename(file)).sort()); return work(trigger); } }, undefined, options);
  t.after(() => removeDir(folder));
  const put = (name: string, text = name) => { mkdirSync(join(folder, name, '..'), { recursive: true }); writeFileSync(join(folder, name), text); };
  /** A look after so many seconds, and one after each number that follows. */
  const look = async (...seconds: number[]) => { for (const more of seconds) await lab.at(lab.clock.now + more * SECOND); };
  const watch = async (more: object = {}, pattern?: string) => (await lab.service.save({ ...plan({ name: 'inbox', module: 'take' }), time: undefined, days: undefined, arrives: { folder, ...(pattern ? { pattern } : {}) }, ...more })).id;
  return { lab, folder, runs, put, look, watch, save: (id: string, more: object) => lab.service.save({ ...lab.store.get(id), revision: lab.store.list().find(item => item.id === id)!.revision, ...more }, id) };
}

test('files that come together are one run, those that were there before are none, and one that changes counts again', async t => {
  const { lab, folder, runs, put, look, watch } = watching(t);
  put('old.xlsx'); put('old.txt');
  const id = await watch({}, '*.xlsx');
  await look(15, 15);
  assert.deepEqual(runs, []);
  put('a.xlsx'); put('b.xlsx'); put('c.txt');
  await look(1);
  assert.deepEqual(runs, [], 'they may not be complete');
  put('c.xlsx');
  await look(10, 5);
  assert.deepEqual(runs, [], 'one more came, so the set is not complete');
  await look(5);
  assert.deepEqual(runs, [['a.xlsx', 'b.xlsx', 'c.xlsx']]);
  const record = lab.last(id);
  assert.deepEqual([record.status, record.trigger, record.startedBy, record.arrived], ['succeeded', 'scheduled', { by: 'files', name: 'a.xlsx', count: 3 }, ['a.xlsx', 'b.xlsx', 'c.xlsx'].map(name => join(folder, name))]);
  await look(15, 15, 60);
  assert.equal(runs.length, 1);
  put('old.xlsx', 'changed');
  await look(1, 10);
  assert.deepEqual(runs.slice(1), [['old.xlsx']]);
  // Taken away and put there again, it is a new one, though it is the same.
  const at = new Date('2026-01-01T00:00:00Z');
  utimesSync(join(folder, 'a.xlsx'), at, at);
  await look(1, 10);
  renameSync(join(folder, 'a.xlsx'), join(folder, 'a.done'));
  await look(15);
  renameSync(join(folder, 'a.done'), join(folder, 'a.xlsx'));
  await look(1, 10);
  assert.deepEqual(runs.slice(2), [['a.xlsx'], ['a.xlsx']]);
});

test('a file that is still being written holds its set back, and after five restless minutes the others go without it', async t => {
  const { folder, runs, put, look, watch } = watching(t);
  await watch();
  put('ready.csv'); put('growing.csv');
  const grow = async () => { appendFileSync(join(folder, 'growing.csv'), 'more'); await look(15); };
  for (let i = 0; i < 21; i++) await grow();
  assert.deepEqual(runs, []);
  await grow();
  assert.deepEqual(runs, [['ready.csv']]);
  await look(15, 15);
  assert.deepEqual(runs.slice(1), [['growing.csv']]);
});

test('Windows shows a file that is being copied at its full size: it waits until the other program lets go of it', { skip: process.platform !== 'win32' }, async t => {
  const { folder, runs, put, look, watch } = watching(t, undefined, { threads: true });
  await watch();
  put('copy.bin');
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${join(folder, 'copy.bin')}','Open','ReadWrite','None'); 'held'; [Console]::In.ReadLine() | Out-Null; $f.Close()`], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => holder.kill());
  await new Promise(done => holder.stdout.once('data', done));
  await look(15, 15, 15);
  assert.deepEqual(runs, []);
  const closed = new Promise(done => holder.once('exit', done));
  holder.stdin.end('\n');
  await closed;
  await look(15);
  assert.deepEqual(runs, [['copy.bin']]);
});

test('files that come while Waymark is closed, or while the schedule is off, are found afterwards', async t => {
  const { lab, runs, put, look, watch } = watching(t);
  put('before.csv');
  const id = await watch();
  await look(15);
  lab.restart();
  put('closed.csv');
  await look(9 * 3600, 10);
  assert.deepEqual(runs, [['closed.csv']]);
  await lab.service.enable(id, false);
  put('off.csv');
  await look(15, 15);
  assert.equal(runs.length, 1);
  await lab.service.enable(id, true);
  await look(10, 10);
  assert.deepEqual(runs.slice(1), [['off.csv']]);
  // Complete, and written down as due: then the process is gone. Nothing is taken twice, and nothing is left out.
  put('due.csv');
  lab.store.arrived({ ...lab.store.get(id), id }, lookInto(lab.store.get(id).arrives!.folder).files!.filter(([name]) => name === 'due.csv'), lab.clock.now);
  lab.restart();
  await look(10, 10);
  assert.deepEqual(runs.slice(2), [['due.csv']]);
});

test('a baseline is taken anew for another folder or pattern and after the trash, and for nothing else', async t => {
  const { lab, folder, runs, put, look, watch, save } = watching(t), other = mkdtempSync(join(tmpdir(), 'wm-inbox-'));
  t.after(() => removeDir(other));
  const id = await watch({}, '*.csv');
  await look(15);
  put('one.csv'); put('one.txt');
  await save(id, { name: 'renamed' });
  await look(10, 10);
  assert.deepEqual(runs, [['one.csv']], 'a new name changes nothing');
  await save(id, { arrives: { folder, pattern: '*.txt' } });
  await look(10, 10);
  assert.equal(runs.length, 1, 'one.txt was there before anybody asked for text');
  writeFileSync(join(other, 'there.txt'), '');
  await save(id, { arrives: { folder: other, pattern: '*.txt' } });
  put('two.txt');
  writeFileSync(join(other, 'new.txt'), '');
  await look(10, 10);
  assert.deepEqual(runs.slice(1), [['new.txt']]);
  lab.service.remove(id);
  writeFileSync(join(other, 'meanwhile.txt'), '');
  await look(15);
  lab.service.restore(id);
  await look(15, 15, 15);
  assert.equal(runs.length, 2);
  writeFileSync(join(other, 'after.txt'), '');
  await look(10, 10);
  assert.deepEqual(runs.slice(2), [['after.txt']]);
});

test('a folder that is not there is said, and when it is back only what is new in it counts', async t => {
  const { lab, folder, runs, put, look, watch } = watching(t);
  put('old.csv');
  const id = await watch();
  await look(15);
  renameSync(folder, `${folder}-away`);
  await look(15);
  assert.deepEqual((await lab.item(id)).waiting, { code: 'NO_FOLDER', folder, why: 'ENOENT' });
  // The empty place where a drive was: the files are not gone.
  mkdirSync(folder);
  await look(60, 15);
  assert.equal((await lab.item(id)).waiting, undefined);
  rmSync(folder, { recursive: true });
  renameSync(`${folder}-away`, folder);
  put('new.csv');
  await look(60, 10, 10);
  assert.deepEqual(runs, [['new.csv']]);
});

test('a clock that was ahead for a minute does not close the eyes of the watch for a year', async t => {
  const { lab, runs, put, look, watch } = watching(t);
  await watch();
  await look(15);
  const real = lab.clock.now;
  put('a.csv');
  await lab.at(real + 365 * DAY);
  await lab.at(real + 5 * SECOND);
  await look(10, 10);
  assert.deepEqual(runs, [['a.csv']]);
});

test('a run that writes into the folder it watches does not start itself for ever, and files of others end its rest', async t => {
  let n = 0;
  const made = (folder: string, clock: { now: number }) => { const file = join(folder, `made-${++n}.csv`), at = new Date(clock.now); writeFileSync(file, 'x'); utimesSync(file, at, at); };
  const lab = watching(t, () => made(lab.folder, lab.lab.clock)), { runs, put, look, watch } = lab, id = await watch();
  put('first.csv');
  await look(10, 10);
  // The first time it may be on purpose: a second step for what the first one made.
  await look(10, 10);
  assert.deepEqual(runs, [['first.csv'], ['made-1.csv']]);
  const starts: number[] = [], from = lab.lab.clock.now;
  for (let seconds = 0; seconds < 80 * 60; seconds += 30) { const before = runs.length; await look(30); if (runs.length > before) starts.push(Math.round((lab.lab.clock.now - from) / MINUTE)); }
  assert.deepEqual(starts.map((at, i) => Math.floor(Math.log2(at - (starts[i - 1] ?? 0)))), [1, 2, 3, 4, 5], `the rests double: at minute ${starts.join(', ')}`);
  assert.equal((await lab.lab.item(id)).waiting!.code, 'OWN_FILES');
  const before = runs.length;
  put('from outside.csv');
  await look(10, 10);
  assert.equal(runs.length, before + 1);
  assert.ok(runs.at(-1)!.includes('from outside.csv'));
});

test('by hand it gets the files of the last run that are still there, or else all that are', async t => {
  const { lab, folder, runs, put, look, watch } = watching(t);
  put('a.csv'); put('b.csv');
  const id = await watch();
  lab.scheduler.run(id);
  await lab.idle();
  assert.deepEqual(runs, [['a.csv', 'b.csv']]);
  put('c.csv');
  await look(10, 10);
  lab.scheduler.run(id);
  await lab.idle();
  assert.deepEqual(runs.slice(1), [['c.csv'], ['c.csv']], 'once more what the last run was for');
  rmSync(join(folder, 'c.csv'));
  await look(15);
  lab.scheduler.run(id);
  await lab.idle();
  assert.deepEqual(runs.slice(3), [['a.csv', 'b.csv']]);
  assert.equal(lab.last(id).startedBy.by, 'trigger');
});

test('one run gets a thousand files at most, and the next one the rest', async t => {
  const { runs, put, look, watch } = watching(t);
  await watch();
  for (let i = 0; i < MOST_AT_ONCE + 7; i++) put(`${String(i).padStart(5, '0')}.jpg`);
  await look(10, 10, 10, 10);
  assert.deepEqual(runs.map(files => files.length), [MOST_AT_ONCE, 7]);
  assert.equal(new Set(runs.flat()).size, MOST_AT_ONCE + 7);
});

test('a folder that is emptied is forgotten in one write, however many files were in it', async t => {
  const { lab } = watching(t), file = join(lab.dir, 'schedules.sqlite'), id = lab.store.save(plan({ module: 'take', arrives: { folder: lab.dir } } as object), START);
  // SQLite counts every transaction that wrote something in the header of its file. Each waits for the disk, on the thread that answers everybody.
  const writes = () => readFileSync(file).readUInt32BE(24), names = (from: number, to: number) => Array.from({ length: to - from }, (_, i): [string, number, number] => [`${String(from + i).padStart(5, '0')} – é汉.csv`, from + i, START + from + i]);
  const look = (files: ReturnType<typeof names>, more: object = {}) => { const before = writes(), news = lab.store.arrivals.news(id, { place: '1:1', digest: 'x', files, ...more }); return { news: news.length, writes: writes() - before, kept: lab.store.arrivals.names(id).length }; };
  assert.deepEqual(look(names(0, 1500)), { news: 0, writes: 1, kept: 1500 }, 'the first look takes note of what is there');
  assert.deepEqual(look(names(0, 1500)), { news: 0, writes: 0, kept: 1500 });
  assert.deepEqual(look(names(700, 1600), { partly: true }), { news: 100, writes: 0, kept: 1500 }, 'what could not be read may be there');
  assert.deepEqual(look(names(700, 1600)), { news: 100, writes: 1, kept: 800 });
  assert.deepEqual(look([]), { news: 0, writes: 1, kept: 0 });
});

test('a folder that is not there, or is a file, is refused when the schedule is saved; a limited token watches none', async t => {
  const { lab, folder, put } = watching(t), save = (arrives: object) => lab.service.save({ ...plan({ module: 'take' }), arrives });
  put('file.csv');
  await assert.rejects(save({ folder: join(folder, 'nowhere') }), /There is no folder .*nowhere/);
  await assert.rejects(save({ folder: join(folder, 'file.csv') }), /is a file/);
  await assert.rejects(save({ folder: 'inbox' }), /Give the full path/);
  await assert.rejects(save({ folder, pattern: '../*.csv' }), /A pattern is a file name/);
  assert.equal(lab.store.list().length, 0);
  assert.equal((await takeStock({ folder })).files!.length, 1);
});

test('for the runner of the operating system one look decides: what was written a moment ago is left for the next', async t => {
  const { lab, folder, put, watch } = watching(t), { store } = lab;
  put('old.csv');
  const id = await watch(), now = Date.now() + 30 * DAY;
  assert.deepEqual(dueNow(store, id, now), { due: false, code: 'NOT_DUE', message: 'No new file has come.', next: undefined });
  put('new.csv');
  const at = new Date(now - 2 * SECOND);
  utimesSync(join(folder, 'new.csv'), at, at);
  assert.equal(dueNow(store, id, now).message, '1 new file is still being written.');
  assert.deepEqual(dueNow(store, id, now + MINUTE), { due: true });
  assert.deepEqual(store.chain.causeOf(id), { arrived: [join(folder, 'new.csv')] });
  renameSync(folder, `${folder}-away`);
  store.chain.forget(id);
  assert.equal(dueNow(store, id, now + HOUR).code, 'NO_FOLDER');
  renameSync(`${folder}-away`, folder);
});

// A look at an address of this computer that has no such share is refused at once, and proves that somebody looked.
const NOWHERE = '\\\\127.0.0.1\\waymark-none\\inbox', SHARE = '\\\\127.0.0.1\\waymark-none', onWindows = { skip: process.platform === 'win32' ? false : 'a path with two slashes in front is a folder of this computer here' };
const byAgent = <T>(work: () => T) => runAs({ agent: 'codex', source: 'mcp-client', transport: 'mcp-http' }, work), byPerson = <T>(work: () => T) => runAs(LOCAL_UI_ACTOR, work);

test('#483 a folder on another computer that an agent names is looked into once a person has said yes to that place', onWindows, async t => {
  const lab = scheduleLab(t, START, { take: () => undefined }), wanted = (more: object = {}) => ({ ...plan({ name: 'inbox', module: 'take' }), time: undefined, days: undefined, arrives: { folder: NOWHERE }, ...more });
  let looks = 0;
  lab.scheduler.arrivals.eyes = { look: async () => { looks++; return { place: '1:1', digest: 'x', files: [] }; }, notReady: async () => [] };
  assert.equal((await byAgent(() => lab.service.when({ text: `when a file arrives in "${NOWHERE}"` })) as { waits?: string }).waits?.startsWith(SHARE), true, 'nor for what a sentence would mean');
  const saved = await byAgent(() => lab.service.save(wanted())) as { id: string; enabled?: boolean; waits?: string };
  assert.equal(saved.enabled, false);
  assert.match(saved.waits!, /^\\\\127\.0\.0\.1\\waymark-none is on another computer.*A person allows this place once/);
  const item = await lab.item(saved.id);
  assert.deepEqual([item.enabled, item.look?.share, item.look?.seen], [false, SHARE, false]);
  await assert.rejects(byAgent(() => lab.service.enable(saved.id, true)), /A person allows this place once/);
  await lab.at(START + MINUTE);
  assert.equal(looks, 0, 'nobody has looked there');

  await byPerson(() => lab.service.enable(saved.id, true));
  await lab.at(START + 2 * MINUTE);
  assert.deepEqual([looks, (await lab.item(saved.id)).look], [1, undefined]);
  // From now on that place is like any other: a schedule takes note of what is there, which fails here because there is nothing.
  await assert.rejects(byAgent(() => lab.service.save(wanted({ arrives: { folder: NOWHERE.toUpperCase() } }))), /no folder|cannot be read/);
  // What a module watches is a look too.
  const module = await byAgent(() => lab.service.save({ ...plan({ name: 'watch', module: 'take' }), watch: '\\\\nas.example\\films\\new' })) as { id: string };
  assert.deepEqual([(await lab.item(module.id)).enabled, (await lab.item(module.id)).look?.share], [false, '\\\\nas.example\\films']);
  // Before a restart and after it.
  lab.restart();
  assert.deepEqual([lab.store.shares.strange({ arrives: { folder: NOWHERE } }), lab.store.shares.strange({ watch: '\\\\nas.example\\films' })], [undefined, '\\\\nas.example\\films']);
});

test('#483 a schedule of an earlier version goes on watching its share', onWindows, async t => {
  const lab = scheduleLab(t, START, { take: () => undefined }), old = plan({ name: 'inbox', module: 'take', arrives: { folder: NOWHERE } });
  const id = lab.store.save(old, START);
  const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(join(lab.dir, 'schedules.sqlite'));
  db.exec('DROP TABLE shares');
  db.close();
  lab.restart();
  assert.deepEqual([lab.store.shares.strange(old), (await lab.item(id)).look, (await lab.item(id)).enabled], [undefined, undefined, true]);
});
