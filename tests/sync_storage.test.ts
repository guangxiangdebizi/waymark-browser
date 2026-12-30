import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, type TestContext } from 'node:test';
import type { SyncStorage } from '../src/core/syncPorts.js';
import type { Space } from '../src/sync/claims.js';
import { ContentStore } from '../src/sync/content.js';
import { contentId } from '../src/sync/keys.js';
import { LocalFolderStorage, localFolderProvider } from '../src/sync/storage/folder.js';
import { swapsVersions } from '../src/sync/storage/probe.js';
import { S3SigV4Storage, s3Provider } from '../src/sync/storage/s3.js';
import { sha256Hex, signV4 } from '../src/sync/storage/sigv4.js';
import { hrefs, webDavProvider } from '../src/sync/storage/webdav.js';
import { removeDir } from './fixtures/removeDir.js';
import { S3_LOGIN, s3Server, webDavServer, type HttpStore } from './fixtures/syncStores.js';

const root = mkdtempSync(join(tmpdir(), 'waymark-sync-storage-'));
after(() => removeDir(root));
let folders = 0;
const folder = () => { const path = join(root, `f${++folders}`); mkdirSync(path); return path; };
const dav = (store: HttpStore, password = 'secret') => webDavProvider.open({ url: `${store.url}/dav`, user: 'me' }, { password });
const s3 = (store: HttpStore, more: Record<string, string> = {}) => s3Provider.open({ url: store.url, bucket: 'mine', prefix: 'waymark data', accessKeyId: S3_LOGIN.accessKeyId, ...more }, { secretAccessKey: S3_LOGIN.secretAccessKey });
const closed = async (t: TestContext, store: Promise<HttpStore>) => { const running = await store; t.after(() => running.close()); return running; };

async function contract(storage: SyncStorage): Promise<void> {
  assert.equal(await storage.read('p/one/x.wmk'), undefined, 'what is not there is an answer, not a failure');
  assert.deepEqual(await storage.list('p/one'), []);
  assert.ok(await storage.create('p/one/x.wmk', Buffer.from('first')));
  assert.equal(await storage.create('p/one/x.wmk', Buffer.from('other')), false, 'a name is written once');
  assert.equal((await storage.read('p/one/x.wmk'))!.data.toString(), 'first');
  await storage.create('p/one/deeper/y.wmk', Buffer.from('y'));
  await storage.create('p/two/ä & é.wmk', Buffer.from('z'));
  assert.deepEqual((await storage.list('p/one')).sort(), ['deeper', 'x.wmk']);
  assert.deepEqual(await storage.list('p/two'), ['ä & é.wmk']);
  assert.deepEqual((await storage.list('p')).sort(), ['one', 'two']);
  await storage.remove('p/one/x.wmk');
  await storage.remove('p/one/x.wmk');
  assert.equal(await storage.read('p/one/x.wmk'), undefined);
}

test('#123 the folder, WebDAV and S3 storages keep the same promises', async t => {
  await contract(new LocalFolderStorage(folder()));
  await contract(dav(await closed(t, webDavServer())));
  await contract(s3(await closed(t, s3Server())));
});

test('#123 S3 lists past the first page', async t => {
  const storage = s3(await closed(t, s3Server('mine', 7)));
  await Promise.all(Array.from({ length: 40 }, (_, n) => storage.create(`p/one/${n}`, Buffer.from(String(n)))));
  assert.equal((await storage.list('p/one')).length, 40);
});

test('#123 a storage that cannot be reached says so and is never taken for an empty one', async t => {
  const gone = folder(), storage = new LocalFolderStorage(gone);
  await storage.create('keys/a.json', Buffer.from('{}'));
  rmSync(gone, { recursive: true });
  for (const work of [() => storage.list('keys'), () => storage.read('keys/a.json'), () => storage.create('keys/b.json', Buffer.from('{}'))]) await assert.rejects(work(), { code: 'SYNC_OFFLINE' });
  assert.throws(() => readdirSync(gone), /ENOENT/, 'the folder is not made again: it may be a stick that is not plugged in');
  for (const [server, make] of [[webDavServer(), dav], [s3Server(), s3]] as const) {
    const store = await closed(t, server), remote = make(store);
    store.down = true;
    await assert.rejects(remote.list('keys'), { code: 'SYNC_OFFLINE' });
    await assert.rejects(remote.create('keys/a', Buffer.from('a')), { code: 'SYNC_OFFLINE' });
  }
  const share = await closed(t, webDavServer());
  await assert.rejects(dav(share, 'wrong').list('keys'), (error: Error & { data?: { reason?: string } }) => /refused the user name or password/.test(error.message) && error.data?.reason === 'sign-in' && !error.message.includes('wrong'));
  await assert.rejects(s3(await closed(t, s3Server()), { bucket: 'other' }).read('keys/a'), /bucket/);
});

test('#123 S3: signatures match the examples of the Amazon S3 API reference', () => {
  const login = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', region: 'us-east-1', at: new Date('2013-05-24T00:00:00Z') }, host = 'https://examplebucket.s3.amazonaws.com';
  const signatureOf = (headers: Record<string, string>) => /Signature=(\w+)$/.exec(headers.authorization)![1];
  assert.equal(signatureOf(signV4({ ...login, method: 'GET', url: new URL(`${host}/test.txt`), headers: { range: 'bytes=0-9' }, payloadHash: sha256Hex('') })), 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(signatureOf(signV4({ ...login, method: 'PUT', url: new URL(`${host}/test%24file.text`), headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' }, payloadHash: sha256Hex('Welcome to Amazon S3.') })), '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
  assert.equal(signatureOf(signV4({ ...login, method: 'GET', url: new URL(`${host}/?max-keys=2&prefix=J`), headers: {}, payloadHash: sha256Hex('') })), '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});

test('#123 S3 works with a computer whose clock is wrong', async t => {
  const store = await closed(t, s3Server());
  store.clockOffMs = 3 * 3600_000;
  const storage = s3(store);
  assert.ok(await storage.create('keys/a', Buffer.from('a')));
  assert.equal((await storage.read('keys/a'))!.data.toString(), 'a');
  assert.ok(Math.abs(storage.clock!()! - Date.now() - store.clockOffMs) < 5000, "the store's clock is the one that counts");
});

test('#123 a store is relied on for one writer at a time only after it has shown that it refuses the second', async t => {
  assert.equal(await swapsVersions(new LocalFolderStorage(folder())), false, 'a folder has nothing atomic between two computers');
  for (const [server, make] of [[webDavServer(), dav], [s3Server(), s3]] as const) {
    const store = await closed(t, server), storage = make(store);
    assert.equal(await swapsVersions(storage), true);
    assert.equal([...store.objects.keys()].length, 0, 'the trial leaves nothing behind');
    store.careless = true;
    assert.equal(await swapsVersions(storage), false, 'one that writes whatever the condition says is used like a folder');
  }
});

test('#123 a password goes over HTTPS or stays in the own network, and is never part of the address', () => {
  assert.throws(() => webDavProvider.open({ url: 'http://cloud.example/dav', user: 'me' }, { password: 'x' }), /https:\/\/ only/);
  assert.throws(() => webDavProvider.open({ url: 'https://me:x@cloud.example/dav' }, {}), /separately/);
  assert.throws(() => webDavProvider.open({}, {}), /address/);
  assert.throws(() => localFolderProvider.open({ folder: 'Sync' }, {}), /full path/);
  for (const url of ['https://cloud.example/dav', 'http://192.168.1.20/dav', 'http://localhost:8080/dav']) assert.ok(webDavProvider.open({ url }, {}));
  assert.equal(s3Provider.open({ bucket: 'b', accessKeyId: 'k', region: 'eu-west-1' }, { secretAccessKey: 's' }).where, 's3.eu-west-1.amazonaws.com/b');
  assert.ok(new S3SigV4Storage({ endpoint: new URL('https://x.example'), region: 'auto', bucket: 'b', prefix: '', accessKeyId: 'k', secretAccessKey: 's' }));
});

test('#123 WebDAV answers of other servers: any namespace prefix, entities and full addresses', () => {
  assert.deepEqual(hrefs('<multistatus xmlns="DAV:"><response><href>/dav/a%20b/</href></response><lp1:href xmlns:lp1="DAV:"> https://x.example/dav/c&amp;d&#x2e;wmk </lp1:href></multistatus>'), ['/dav/a%20b/', 'https://x.example/dav/c&d.wmk']);
});

test('#439 a locked file on a WebDAV share is neither written nor taken', async t => {
  const store = await closed(t, webDavServer()), storage = dav(store);
  const space: Space = { tag: 'ab'.repeat(16), keys: { seal: randomBytes(32), sign: randomBytes(32), id: 'test', protocol: 'swap' } };
  const content = new ContentStore(space, storage), piece = Buffer.from('a piece of a profile');
  store.locks = Infinity;
  const first = await Promise.allSettled([content.put(piece), content.put(piece)]);
  assert.deepEqual(first.map(result => result.status === 'rejected' && result.reason.code), ['SYNC_OFFLINE', 'SYNC_OFFLINE'], 'whoever waits for the same piece hears it too');
  assert.match(String((first[0] as PromiseRejectedResult).reason.message), /locked/);
  const id = contentId(space.keys, piece);
  assert.deepEqual(await content.missing([id]), [id], 'the piece is still to be sent');
  store.locks = 2;
  assert.equal(await content.put(piece), id, 'a lock that goes away is waited for');
  assert.deepEqual(await content.get(id), piece);
  assert.equal(content.sent.pieces, 1);
  store.locks = 1;
  assert.ok(await storage.create('p/x.wmk', Buffer.from('one')));
  const { tag: version } = (await storage.read('p/x.wmk'))!;
  store.locks = 1;
  assert.equal(await storage.create('p/x.wmk', Buffer.from('two')), false, 'after the lock the name is taken');
  store.locks = Infinity;
  await assert.rejects(storage.replace!('p/x.wmk', Buffer.from('two'), version!), { code: 'SYNC_OFFLINE' });
  store.locks = 0;
  assert.equal(await storage.replace!('p/x.wmk', Buffer.from('two'), '"other"'), false, 'another version there is an answer');
});
