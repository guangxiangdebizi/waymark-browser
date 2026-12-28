import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TabDownloads } from '../src/app/tabDownloads.js';
import { DownloadStore } from '../src/browser/Downloads.js';
import { PageDownloads } from '../src/browser/session/PageDownloads.js';
import type { ArrivingFile } from '../src/core/arrivingFile.js';

/** The window's part without Electron: which files are taken over, and what is left to the browser's own "Save as" box. */
function window(tabs: Record<number, { owner: 'agent' | 'user'; opener?: number }>, worked: number[] = []) {
  const closed: number[] = [], given: number[] = [], store = new EventEmitter();
  const downloads = new TabDownloads({ get: id => tabs[id] }, id => closed.push(id));
  downloads.watch(store as never);
  downloads.onFile((tab, file) => { given.push(tab); void file.dispose(); }, tab => worked.includes(tab));
  return {
    closed, given,
    save(id: number, address: string) {
      let path: string | undefined;
      const item = Object.assign(new EventEmitter(), { setSavePath: (to: string) => { path = to; }, getFilename: () => 'report.csv', getURL: () => 'https://site.test/report.csv', getMimeType: () => 'text/csv', cancel() {} });
      store.emit('will-download', {}, item, { id, getURL: () => address });
      return { item, asked: path === undefined };
    }
  };
}
const turn = () => new Promise(resolve => setImmediate(resolve));

test('a file in an agent\'s tab goes to the list, and the empty tab it was opened in goes away', async () => {
  const w = window({ 1: { owner: 'agent' }, 2: { owner: 'agent', opener: 1 } });
  assert.equal(w.save(1, 'https://site.test/').asked, false);
  assert.equal(w.save(2, 'about:blank#token').asked, false);
  await turn();
  assert.deepEqual([w.given, w.closed], [[1, 1], [2]]);
});

test('the window hears of the tab a file belongs to and of the one it was opened in, and not of a file the person is asked about', async () => {
  const begun: number[][] = [], store = new EventEmitter(), tabs: Record<number, { owner: 'agent' | 'user'; opener?: number }> = { 1: { owner: 'agent' }, 2: { owner: 'agent', opener: 1 }, 3: { owner: 'user' } };
  const told: Array<string | undefined> = [], downloads = new TabDownloads({ get: id => tabs[id] }, () => undefined, ids => { begun.push(ids); return file => told.push(file?.status); });
  downloads.watch(store as never);
  downloads.onFile((_tab, file) => { file.told?.({ id: 'x', name: 'report.csv', status: 'saved' }); void file.dispose(); }, () => false);
  for (const [id, url] of [[1, 'https://site.test/'], [2, 'about:blank#token'], [3, 'https://site.test/']] as const) {
    store.emit('will-download', {}, Object.assign(new EventEmitter(), { setSavePath() {}, getFilename: () => 'report.csv', getURL: () => 'https://site.test/report.csv', getMimeType: () => 'text/csv', cancel() {} }), { id, getURL: () => url });
  }
  await turn();
  assert.deepEqual([begun, told], [[[1, 1], [1, 2]], ['saved', 'saved']]);
});

test('a person who saves a file in a tab of their own is asked where, until an agent works in that tab', async () => {
  const tabs = { 1: { owner: 'user' as const }, 2: { owner: 'user' as const, opener: 1 } };
  const own = window(tabs);
  assert.equal(own.save(1, 'https://site.test/').asked, true);
  const { item, asked } = own.save(2, 'about:blank');
  assert.equal(asked, true);
  await turn();
  assert.deepEqual([own.given, own.closed], [[], []], 'the tab stays while the box is open');
  item.emit('done', {}, 'completed');
  assert.deepEqual(own.closed, [2]);
  const shared = window(tabs, [1]);
  assert.equal(shared.save(1, 'https://site.test/').asked, false);
  assert.equal(shared.save(2, 'about:blank').asked, false);
  assert.deepEqual(shared.given, [1, 1]);
});

test('the window is told when a file is taken up and what became of it, and nothing more of one that somebody stopped', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'waymark-told-')), page = Object.assign(new EventEmitter(), { url: () => 'https://site.test/' });
  let arrives!: (tab: number, file: ArrivingFile) => void;
  const files = new PageDownloads({
    audit: { record() {} }, downloads: new DownloadStore({}, join(directory, 'downloads')), ids: new WeakMap([[page, 1]]), pages: new Map([[1, page]]), tabOwnership: new Map([[1, { taskId: 'task1' }]]),
    dialogs: { pageOfShell: () => 1 }, driver: { files: { onFile: (listener: typeof arrives) => { arrives = listener; } } }, profileOf: async () => 'default', targetIdOf: async () => undefined
  } as never);
  files.attach(page as never);
  const give = (name: string) => {
    const told: Array<string | undefined> = [], path = join(directory, name);
    let done!: () => void, stop!: () => void;
    const whole = new Promise<string>((resolve, reject) => { done = () => resolve(path); stop = () => reject(new Error('stopped')); });
    writeFileSync(path, name);
    arrives(7, { name, url: `https://site.test/${name}`, path: () => whole, cancel: async () => stop(), dispose: async () => undefined, told: file => { told.push(file?.status); if (told.length === 1) throw new Error('the window is closing'); } });
    return { told, done };
  };
  const settled = async (look: () => Promise<boolean> | boolean) => { for (const end = Date.now() + 5000; !await look(); await turn()) assert.ok(Date.now() < end, 'it never came'); };
  const one = give('one.csv');
  await settled(() => one.told.length === 1);
  one.done();
  await settled(() => one.told.length === 2);
  assert.deepEqual(one.told, ['running', 'saved'], 'a window in trouble does not cost the file');
  const two = give('two.csv');
  await settled(async () => (await files.list()).some(({ name }) => name === 'two.csv'));
  await files.remove((await files.list()).find(({ name }) => name === 'two.csv')!.id);
  assert.deepEqual(two.told, ['running', undefined]);
  assert.deepEqual((await files.list()).map(({ name, status, taskId }) => [name, status, taskId]), [['one.csv', 'saved', 'task1']]);
  rmSync(directory, { recursive: true, force: true });
});
