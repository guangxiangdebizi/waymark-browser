import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { LocalFolderStorage } from '../src/sync/storage/folder.js';
import { cookie, FakeComputer, vaultOf } from './fixtures/syncComputer.js';
import { code, newest, place } from './fixtures/syncPair.js';
import { Provider } from './fixtures/syncStores.js';

// ----- a folder that a provider carries between two computers -----
async function carried() {
  const at = place(), provider = new Provider(join(at, 'cloud')), [one, two] = [new LocalFolderStorage(provider.a), new LocalFolderStorage(provider.b)];
  await vaultOf(one).setUp('claims');
  provider.settle();
  return { provider, a: new FakeComputer('DESK', at, one), b: new FakeComputer('LAPTOP', at, two) };
}

test('#123 provider: a version that arrives late, out of order or in part is waited for and never used half', async () => {
  const { provider, a, b } = await carried();
  await a.open(); a.write('Local Storage/leveldb/1.ldb', Buffer.alloc(9000, 1)); a.write('IndexedDB/x.indexeddb.leveldb/1.ldb', Buffer.from(Array.from({ length: 9000 }, (_, n) => n & 255))); a.jar = [cookie('sid', '1')]; await a.close();
  // The end of the lease has come, and the version it speaks of has not.
  provider.carry(items => items.filter(([, , name]) => name.includes('/lease/')));
  await assert.rejects(b.open(), code('SYNC_NEEDS_PERSON', 'arriving'));
  // The version is there, and what it consists of is not.
  provider.carry(items => items.filter(([, , name]) => name.includes('/versions/')));
  await assert.rejects(b.open(), code('SYNC_NEEDS_PERSON', 'arriving'));
  // The pieces come last to first, each cut off at first.
  provider.carry(items => [...items].reverse(), { partly: true });
  await assert.rejects(b.open(), code('SYNC_NEEDS_PERSON', 'arriving'));
  assert.deepEqual(b.jar, []);
  assert.deepEqual(Object.keys(b.content()), ['cookies'], 'nothing was put in place');
  provider.settle();
  await b.open();
  assert.deepEqual(b.content(), a.content());
});

test('#123 provider: a lease that has not arrived cannot be seen, and what comes of it is noticed and not overwritten', async () => {
  const { provider, a, b } = await carried();
  await a.open(); a.jar = [cookie('sid', 'common')]; await a.close();
  provider.settle();
  // Both open before either has heard of the other: a folder cannot prevent it, and this is what is promised instead.
  await a.open(); await b.open();
  provider.settle();
  await a.profile.catchUp(); await b.profile.catchUp();
  assert.deepEqual([a.profile.overlap[0]?.computer.name, b.profile.overlap[0]?.computer.name], ['LAPTOP', 'DESK'], 'each is told while there is still time to close one');
  a.jar = [cookie('sid', 'desk')]; b.jar = [cookie('sid', 'laptop')];
  await a.close(); await b.close();
  provider.settle();
  await a.profile.catchUp(); await b.profile.catchUp();
  for (const computer of [a, b]) {
    const { standing } = await newest(computer);
    assert.equal(standing.kind, 'several');
    assert.equal(standing.kind === 'several' && standing.tips.length, 2);
  }
  assert.deepEqual([a.jar[0].value, b.jar[0].value], ['desk', 'laptop']);
  // Both see the same two, in the same order, so whoever chooses means the same.
  assert.deepEqual((await newest(a)).versions.map(({ id }) => id), (await newest(b)).versions.map(({ id }) => id));
  await b.profile.decide('here');
  provider.settle();
  await a.profile.catchUp();
  await a.open();
  assert.equal(a.jar[0].value, 'laptop');
});

test('#123 provider: conflict copies are read as what they are and never taken for a version of their own', async () => {
  const { provider, a, b } = await carried();
  await a.open(); a.write('Local Storage/leveldb/1.ldb', Buffer.alloc(9000, 1)); a.jar = [cookie('sid', '1')]; await a.close();
  provider.settle();
  const names = readdirSync(provider.b, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.wmk') && !name.includes('lease'));
  // Each of them once more under a provider's second name, and one of each kind under that name only.
  const copyNames = [(name: string) => name.replace('.wmk', ' (1).wmk'), (name: string) => name.replace('.wmk', '-LAPTOP.wmk'), (name: string) => name.replace('.wmk', '.sync-conflict-20261223-101010-ABCDEFG.wmk')];
  names.forEach((name, n) => writeFileSync(join(provider.b, copyNames[n % 3](name)), readFileSync(join(provider.b, name))));
  const content = names.find(name => name.includes('content'))!, version = names.find(name => name.includes('versions'))!;
  for (const name of [content, version]) writeFileSync(join(provider.b, name), 'cut');
  await b.open();
  assert.deepEqual(b.content(), a.content());
  assert.equal((await newest(b)).versions.length, 1);
});

test('#123 provider: two computers set the same folder up before either saw the other', async () => {
  const at = place(), provider = new Provider(join(at, 'cloud')), [one, two] = [new LocalFolderStorage(provider.a), new LocalFolderStorage(provider.b)];
  await vaultOf(one).setUp('claims'); await vaultOf(two).setUp('claims');
  const a = new FakeComputer('DESK', at, one);
  await a.open(); a.jar = [cookie('sid', '1')]; await a.close();
  provider.settle();
  // A new look at the keys, as after the half minute between two looks.
  const later = new FakeComputer('LAPTOP', at, new LocalFolderStorage(provider.b));
  await later.open();
  assert.equal(later.jar[0].value, '1');
  await later.close();
});
