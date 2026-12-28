import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SYNC_STATE_FILE } from '../src/core/syncPorts.js';
import { openKeyRecord } from '../src/sync/keys.js';
import { LocalFolderStorage } from '../src/sync/storage/folder.js';
import { Vault } from '../src/sync/vault.js';
import { filesWith } from './fixtures/secretStores.js';
import { cookie, FakeComputer, PASSPHRASE } from './fixtures/syncComputer.js';
import { code, newest, pair } from './fixtures/syncPair.js';

test('#123 what travels: cookies, site data, the device and the settings; caches and what belongs to one computer do not', async t => {
  const { a, b, cloud } = await pair(t);
  writeFileSync(join(a.dir, 'persona.json'), JSON.stringify({ os: 'linux', seed: 'device-7', allowCrossOs: false }));
  writeFileSync(join(a.dir, 'persona-mode.json'), JSON.stringify({ mode: 'persona' }));
  writeFileSync(join(a.dir, 'waymark-instance.json'), '{"token":"one"}');
  a.options = { label: 'Shop', proxy: 'http://user:pw@proxy.example:8080', extensions: ['abcdefghijklmnopabcdefghijklmnop'], geo: 'DE' }; a.group = 'shops';
  b.options = {};
  await a.open();
  a.write('Local Storage/leveldb/000005.ldb', Buffer.alloc(5000, 7)); a.write('Local Storage/leveldb/LOG', 'noise'); a.write('Local Storage/leveldb/LOCK', '');
  a.write('IndexedDB/https_shop.example_0.indexeddb.leveldb/000003.log', 'cart'); a.write('IndexedDB/https_shop.example_0.indexeddb.blob/1/00/4', Buffer.alloc(9_000_000, 3));
  a.write('Cache/data_1', 'cache'); a.write('Network/Cookies', 'sealed for this computer');
  a.jar = [cookie('sid', 'secret-session', { partitionKey: { topLevelSite: 'https://x.example', hasCrossSiteAncestor: true } }), cookie('tab', 'until-closed', { session: true, expires: -1 })];
  await a.close();
  await b.open();
  assert.deepEqual(b.jarNow(), a.jarNow(), 'cookies as DevTools gives them, those of the session included');
  assert.ok(Object.keys(b.content()).some(name => name.startsWith('IndexedDB/https_shop.example_0.indexeddb.blob')));
  const { [`Local Storage/leveldb/LOG`]: _log, [`Local Storage/leveldb/LOCK`]: _lock, ...site } = a.content();
  const { [`Local Storage/leveldb/LOCK`]: _lock2, ...there } = b.content();
  assert.deepEqual(there, site);
  assert.deepEqual(b.options, a.options); assert.equal(b.group, 'shops');
  assert.equal(JSON.parse(readFileSync(join(b.dir, 'persona.json'), 'utf8')).seed, 'device-7', 'a signed-in profile keeps its device');
  assert.deepEqual(readdirSync(b.browserDir).sort(), ['IndexedDB', 'Local Storage'], 'no cache and no cookie file of the other computer');
  assert.ok(!readdirSync(b.dir).includes('waymark-instance.json'));
  assert.deepEqual(filesWith(cloud, ['secret-session', 'shop.example', 'proxy.example', 'device-7', 'cart', 'shops', 'DESK', 'shop']), [], 'the provider learns nothing');
  assert.ok(!readdirSync(cloud, { recursive: true, encoding: 'utf8' }).some(name => /shop|desk/i.test(name)), 'not even from the names');
  assert.deepEqual(filesWith(b.dir, ['secret-session']), [], 'and between two browsers the cookies are sealed here as well');
});

test('#123 a second version sends only what changed', async t => {
  const { a } = await pair(t);
  await a.open();
  for (let n = 0; n < 30; n++) a.write(`IndexedDB/https_shop.example_0.indexeddb.leveldb/${n}.ldb`, Buffer.from(Array.from({ length: 50_000 }, (_, at) => (at * (n + 7) * 2654435761 >>> 13) & 255)));
  await a.close();
  const first = (await newest(a)).versions[0];
  await a.open();
  a.write('IndexedDB/https_shop.example_0.indexeddb.leveldb/31.ldb', Buffer.from(Array.from({ length: 20_000 }, (_, at) => (at * 16807 >>> 5) & 255)));
  await a.close();
  const second = (await newest(a)).versions[0];
  assert.equal(second.gen, 2);
  assert.ok(second.bytes > first.bytes && second.sent < 40_000, `sent ${second.sent} of ${second.bytes}`);
  await a.open(); await a.close();
  assert.equal((await newest(a)).versions[0].gen, 2, 'nothing changed, so nothing is sent');
});

test('#123 a browser that was killed leaves the other computers’ version alone until a person has looked', async t => {
  const { a, b } = await pair(t);
  await a.open(); a.write('Local Storage/leveldb/000003.log', 'good'); a.jar = [cookie('sid', 'good')]; await a.close();
  await a.open(); a.write('Local Storage/leveldb/000003.log', 'half written'); await a.kill();
  assert.equal(a.profile.now.review?.why, 'crash');
  await a.profile.catchUp();
  assert.equal((await newest(a)).versions[0].gen, 1, 'nothing was sent');
  await assert.rejects(a.profile.sendNow(), code('SYNC_NEEDS_PERSON', 'review'));
  await assert.rejects(b.open(), (error: Error) => code('PROFILE_SYNC_LOCKED', 'review-there')(error) && /DESK/.test(error.message));
  // It can be used on here, and that still sends nothing.
  await a.open(); await a.close();
  assert.equal((await newest(a)).versions[0].gen, 1);
  await a.profile.decide('there');
  assert.equal(Buffer.from(a.content()['Local Storage/leveldb/000003.log'], 'base64').toString(), 'good');
  const { versions } = await newest(a);
  assert.deepEqual(versions.map(({ why }) => why).sort(), ['aside', 'closed'], 'the copy that was put away can still be had');
  await b.open();
  assert.equal(Buffer.from(b.content()['Local Storage/leveldb/000003.log'], 'base64').toString(), 'good');
  await b.close();
  // The other answer: this computer's copy is the good one.
  await a.open(); a.write('Local Storage/leveldb/000003.log', 'kept after the crash'); await a.kill();
  await a.profile.decide('here');
  await b.open();
  assert.equal(Buffer.from(b.content()['Local Storage/leveldb/000003.log'], 'base64').toString(), 'kept after the crash');
});

test('#123 Waymark itself was killed: at the next start the open profile waits for a person', async t => {
  const { a, at } = await pair(t);
  await a.open(); a.write('Local Storage/leveldb/000003.log', 'x');
  const again = new FakeComputer('DESK', at, new LocalFolderStorage(join(at, 'cloud')));
  await again.profile.resume(false);
  assert.equal(again.profile.now.review?.why, 'stopped');
  // Its browser was handed over to the next Waymark: then it is simply still open.
  const { a: c, at: there } = await pair(t);
  await c.open();
  const next = new FakeComputer('DESK', there, new LocalFolderStorage(join(there, 'cloud')));
  await next.profile.resume(true);
  assert.equal(next.profile.now.review, undefined);
  assert.ok(next.profile.now.open);
});

test('#123 a wrong passphrase opens nothing and changes nothing', async t => {
  const { a, at, cloud } = await pair(t);
  await a.open(); await a.close();
  const files = () => readdirSync(cloud, { recursive: true }).length, before = files();
  const stranger = new FakeComputer('OTHER', at, new LocalFolderStorage(cloud), { passphrase: 'another passphrase' });
  await assert.rejects(stranger.open(), /This passphrase does not open/);
  assert.equal(files(), before);
  await assert.rejects(new Vault(new LocalFolderStorage(cloud), 'another passphrase').setUp('claims'), /This passphrase does not open/, 'and it does not set the folder up a second time');
});

/** Every file of the storage, longest first. */
const sealed = (cloud: string, part: string) => readdirSync(cloud, { recursive: true, encoding: 'utf8' }).filter(name => name.includes(`${part}`) && name.endsWith('.wmk')).map(name => join(cloud, name)).sort((x, y) => statSync(y).size - statSync(x).size);

test('#123 one changed byte anywhere is noticed: nothing of that version is used and what is here stays', async t => {
  for (const part of ['content', 'versions']) {
    const { a, b, cloud } = await pair(t);
    await a.open(); a.write('IndexedDB/https_shop.example_0.indexeddb.leveldb/1.ldb', Buffer.alloc(20_000, 5)); a.jar = [cookie('sid', 'v1')]; await a.close();
    await b.open(); b.jar = [cookie('sid', 'v2')]; b.write('IndexedDB/https_shop.example_0.indexeddb.leveldb/2.ldb', Buffer.from(Array.from({ length: 30_000 }, (_, at) => (at * 48271 >>> 3) & 255))); await b.close();
    const kept = a.content(), file = part === 'versions' ? sealed(cloud, part).sort().at(-1)! : sealed(cloud, part)[0], data = readFileSync(file);
    data[Math.floor(data.length / 2)] ^= 1;
    writeFileSync(file, data);
    await assert.rejects(a.open(), code('SYNC_NEEDS_PERSON', 'arriving'), part);
    assert.deepEqual(a.content(), kept, part);
    data[Math.floor(data.length / 2)] ^= 1;
    writeFileSync(file, data);
    await a.open();
    assert.equal(a.jar[0].value, 'v2');
  }
  const { a, cloud } = await pair(t);
  await a.open(); await a.close();
  const [record] = readdirSync(join(cloud, 'waymark-sync', 'keys')), text = readFileSync(join(cloud, 'waymark-sync', 'keys', record), 'utf8');
  assert.equal(await openKeyRecord(PASSPHRASE, Buffer.from(text.replace('"claims"', '"swap"'))), undefined, 'the key record is signed as well');
});

test('#123 another system: refused until a person agrees, once; the device stays the one its sites know', async t => {
  const { a, b } = await pair(t, 'folder', { os: 'win32' });
  writeFileSync(join(a.dir, 'persona.json'), JSON.stringify({ os: 'linux', seed: 'd' }));
  await a.open(); a.jar = [cookie('sid', '1')]; await a.close();
  await assert.rejects(b.open(), (error: Error) => code('SYNC_NEEDS_PERSON', 'other-system')(error) && /Linux/.test(error.message));
  assert.deepEqual(b.jar, []);
  await b.profile.catchUp();
  assert.deepEqual(b.jar, [], 'and nothing is taken behind their back');
  await b.profile.agree();
  await b.open();
  assert.equal(b.jarNow()[0].value, '1');
  const device = JSON.parse(readFileSync(join(b.dir, 'persona.json'), 'utf8'));
  assert.deepEqual([device.seed, device.os, device.allowCrossOs], ['d', 'linux', true], 'marked as a device of another system than this computer');
  await b.close();
  await a.open(); await a.close().then(() => b.open());
  assert.ok(b.running, 'the next time nobody is asked');
});

test('#123 reasons to ask first: a device that is the computer itself, a proxy of the other computer, an older browser', async t => {
  const { a, b } = await pair(t);
  writeFileSync(join(a.dir, 'persona-mode.json'), JSON.stringify({ mode: 'host' }));
  await a.open(); await a.close();
  await assert.rejects(b.open(), code('SYNC_NEEDS_PERSON', 'own-device'));
  const second = await pair(t);
  second.a.options = { proxy: 'socks5://127.0.0.1:7890' };
  await second.a.open(); await second.a.close();
  await assert.rejects(second.b.open(), code('SYNC_NEEDS_PERSON', 'proxy'));
  second.b.options = { proxy: 'http://own.example:3128' };
  await second.b.open();
  assert.equal(second.b.options.proxy, 'http://own.example:3128', "this computer's own proxy stays");
  await second.b.close();
  assert.equal(second.a.options.proxy, 'socks5://127.0.0.1:7890');
  const third = await pair(t);
  third.a.version = '161.0.0.0';
  await third.a.open(); await third.a.close();
  await assert.rejects(third.b.open(), code('SYNC_NEEDS_PERSON', 'older-browser'));
});

test('#123 offline: refused with the risk, opened when a person says so, and what comes of it is two versions', async t => {
  const { a, b, store } = await pair(t, 'webdav');
  await a.open(); a.jar = [cookie('sid', '1')]; await a.close();
  await b.open(); await b.close();
  store!.down = true;
  await assert.rejects(a.open(), (error: Error) => code('SYNC_OFFLINE', 'offline')(error) && /two versions/.test(error.message));
  await a.profile.openAnyway();
  await a.open(); a.jar = [cookie('sid', 'offline')];
  await a.close();
  assert.equal(a.profile.problem?.code, 'SYNC_OFFLINE');
  assert.ok(a.profile.now.changed, 'kept here until it can be sent');
  store!.down = false;
  await b.open(); b.jar = [cookie('sid', 'elsewhere')]; await b.close();
  await a.profile.catchUp();
  const { standing } = await newest(a);
  assert.equal(standing.kind, 'several');
  assert.equal(a.profile.problem?.code, 'SYNC_CONFLICT');
  assert.equal(a.jar[0].value, 'offline', 'neither side was overwritten');
});

test('#123 the storage goes away while the profile is open here: it is still this computer’s when it comes back', async t => {
  const { a, b, store } = await pair(t, 's3');
  await a.open();
  store!.down = true;
  await a.close();
  await a.open(); a.jar = [cookie('sid', 'later')]; await a.close();
  store!.down = false;
  await assert.rejects(b.open(), code('PROFILE_SYNC_LOCKED', 'in-use'));
  await a.profile.catchUp();
  assert.equal(a.profile.problem, undefined);
  await b.open();
  assert.equal(b.jar[0].value, 'later');
});

test('#123 settings changed on both computers are merged, each by who changed it', async t => {
  const { a, b } = await pair(t);
  a.options = { label: 'Shop', geo: 'DE' };
  await a.open(); await a.close();
  await b.open(); await b.close();
  a.options = { ...a.options, label: 'Shop 2' };
  await a.profile.catchUp();
  b.options = { ...b.options, geo: 'FR' };
  await b.profile.takeNow().catch(code('SYNC_CONFLICT'));
  assert.deepEqual([b.options.label, b.options.geo], ['Shop 2', 'FR']);
  await b.profile.catchUp();
  await a.profile.catchUp();
  assert.deepEqual(a.options, { label: 'Shop 2', geo: 'FR' });
});

test('#123 killed while a newer version was put in place: put in place again, not half of it', async t => {
  const { a, b } = await pair(t);
  await a.open(); a.write('Local Storage/leveldb/1.ldb', Buffer.alloc(3000, 1)); a.write('IndexedDB/x.indexeddb.leveldb/1.ldb', Buffer.alloc(3000, 2)); a.jar = [cookie('sid', '1')]; await a.close();
  const { versions: [version] } = await newest(a);
  // What such an end leaves behind: one folder swapped, its predecessor beside it, the other one still to come.
  b.write('Local Storage.restore-rollback-zz/old', 'old'); b.write('IndexedDB.sync-zz/1.ldb', 'part');
  b.profile.save({ placing: { version: { id: version.id, gen: 1 }, stamp: 'zz' }, folder: 'engine-chrome' });
  await b.open();
  assert.deepEqual(b.content(), a.content());
  assert.deepEqual(readdirSync(b.browserDir).sort(), ['IndexedDB', 'Local Storage']);
});

test('#123 turned off and on again: what is here is the version that is there, not a second one', async t => {
  const { a, b, at, cloud } = await pair(t);
  await a.open(); a.write('Local Storage/leveldb/000003.log', 'one'); a.jar = [cookie('sid', 'one')]; await a.close();
  const again = async (jar = a.jar) => {
    await a.profile.leave();
    rmSync(join(a.dir, SYNC_STATE_FILE));
    const next = new FakeComputer('DESK', at, new LocalFolderStorage(cloud), { id: 'abcdefabcdef' });
    next.jar = jar;
    await next.profile.begin(); await next.profile.catchUp();
    return next;
  };
  let back = await again(), view = await newest(back);
  assert.deepEqual([view.versions.length, view.standing.kind], [1, 'same']);
  // The other computer went on in between: what is here is an older version, and is brought up to date.
  await b.open(); b.jar = [cookie('sid', 'two')]; await b.close();
  await back.profile.leave();
  back = await again(back.jar);
  await back.profile.catchUp();
  view = await newest(back);
  assert.deepEqual([view.versions.length, view.standing.kind], [2, 'same']);
  await back.open();
  assert.equal(back.jarNow()[0].value, 'two');
  await back.close();
  // What no version has is another one, as before.
  await back.profile.leave();
  back.write('Local Storage/leveldb/000003.log', 'only here');
  assert.equal((await newest(await again(back.jar))).standing.kind, 'several');
});
