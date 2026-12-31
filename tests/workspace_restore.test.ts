import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkspaceStore } from '../src/browser/WorkspaceStore.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';

test('#517: a failed tab cannot block its neighbours or be parked under another account', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-workspace-'));
  t.after(() => removeDir(root));
  const config = loadConfig('desktop', { local: 'absent.json', quiet: true });
  config.browser.userDataDir = root;
  const store = new WorkspaceStore(config);
  const url = 'http://127.0.0.1:9/private', title = 'private';
  const missing = { id: 12, url, title, profile: 'deleted', openedBy: { agent: 'agent-1' }, task: 'task-1', temporary: 30 };
  const failed = { id: 3, url, title };
  const pinned = { id: 4, url, title, pinnedReason: 'submission result' };
  const other = { id: 5, url, title };
  writeFileSync(join(root, 'waymark-workspace.json'), JSON.stringify({
    savedAt: new Date(), nextPageId: 6, activePage: 12, tabs: [missing, failed, pinned, other]
  }));
  const parked: number[] = [], closed: number[] = [];
  let next = 0;
  await store.restore({
    context: { pages: () => [] }, hasPage: () => false, nextId: () => 0, setNextId: id => { next = id; },
    park(tab) { parked.push(tab.id); return tab.id !== failed.id; },
    createPage: async () => { throw new Error('private launch detail'); },
    register: () => assert.fail(), hasRegistered: () => false, setActive: () => assert.fail(),
    setTitle: () => assert.fail(), setProfile: () => assert.fail(), setOpener: () => assert.fail(), markReported: () => assert.fail(),
    addTombstone: id => closed.push(id), lazyTabs: new Map(), serverHost: '127.0.0.1', serverPort: 9222
  });
  assert.equal(next, 13, 'the missing tab keeps its number');
  assert.deepEqual(parked, [3, 5]);
  assert.deepEqual(closed, [4]);
  assert.deepEqual(store.deferredTabs(), [
    { id: 12, profile: 'deleted', reason: 'missing_profile', file: 'waymark-workspace.json' },
    { id: 3, profile: 'default', reason: 'open_failed', file: 'waymark-workspace.json' }
  ]);
  store.save({ nextPageId: next, activePage: 0, pages: new Map(), lazyTabs: new Map(), profiles: new Map(),
    titles: new Map(), openers: new Map(), pinnedPages: new Map(), parked: new Map([[other.id, other]]) });
  assert.deepEqual(store.load()?.tabs, [other, missing, failed]);
});
