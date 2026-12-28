import assert from 'node:assert/strict';
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import * as zlib from 'node:zlib';
import { mergeBookmarks } from '../src/browser/cookies/bookmarks.js';
import { mergeHistory, readDomStorage } from '../src/browser/cookies/browserDatabases.js';
import { firefoxLockHeld, type DiscoveredSource } from '../src/browser/cookies/browserDiscovery.js';
import { extractFromSource } from '../src/browser/cookies/cookieExtractor.js';
import { readLevelDb, unsnappy } from '../src/browser/cookies/leveldb.js';
import { databaseFolders } from '../src/browser/cookies/readerBrowser.js';
import { readLocalStorage, readSessionStorage } from '../src/browser/cookies/siteStorage.js';
import { copyOut, READABLE, scratchFolder } from '../src/browser/cookies/sourceFiles.js';
import { removeDir } from './fixtures/removeDir.js';

/** Missing before Node.js 22.15. Waymark starts there all the same, and values packed this way are refused by name. */
const { zstdCompressSync } = zlib as Partial<typeof zlib>;

// #87: what an import from an installed browser takes besides cookies. No test opens a browser profile of this computer.
const temp = (t: TestContext) => { const at = mkdtempSync(join(tmpdir(), 'wm-87i-')); t.after(() => removeDir(at)); return at; };
const put = (at: string, data: string | Buffer) => { mkdirSync(join(at, '..'), { recursive: true }); writeFileSync(at, data); };
/** Names, contents and times of everything below a folder. */
const state = (folder: string): string => JSON.stringify((readdirSync(folder, { recursive: true }) as string[]).sort().map(name => { const at = join(folder, name), info = statSync(at, { throwIfNoEntry: false }); return [name, info?.mtimeMs, info?.isFile() ? createHash('sha256').update(readFileSync(at)).digest('hex') : '']; }));

/** A database whose last rows are in its -wal alone, as a browser that runs or was killed leaves it. */
function withWal(file: string, before: string, after: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  const maker = `${file}.maker`, db = new DatabaseSync(maker);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${before}; PRAGMA wal_checkpoint(TRUNCATE); ${after}`);
  for (const suffix of ['', '-wal']) writeFileSync(file + suffix, readFileSync(maker + suffix));
  db.close();
}

test('#87: only what is on the list is copied, the source does not change, and a link leads nowhere', t => {
  const root = temp(t), profile = join(root, 'Default'), secret = join(root, 'outside');
  put(join(secret, 'id_rsa'), 'TRAP');
  for (const name of ['Preferences', 'Login Data', 'Extension State/1', 'Bookmarks', 'Local Storage/leveldb/CURRENT', 'Local Storage/leveldb/LOCK', 'Session Storage/CURRENT']) put(join(profile, name), name);
  const before = state(root), all = Object.values(READABLE).flat(), to = join(root, '..', 'copy');
  t.after(() => removeDir(to));
  copyOut(profile, all, to);
  assert.deepEqual((readdirSync(to, { recursive: true }) as string[]).map(name => name.replaceAll('\\', '/')).filter(name => statSync(join(to, name)).isFile()).sort(), ['Bookmarks', 'Local Storage/leveldb/CURRENT', 'Session Storage/CURRENT']);
  assert.equal(state(root), before);
  symlinkSync(secret, join(profile, 'IndexedDB'), 'junction');
  assert.throws(() => copyOut(profile, ['IndexedDB'], to), /is a link to another place/);
  mkdirSync(join(profile, 'WebStorage'));
  symlinkSync(secret, join(profile, 'Local Storage', 'leveldb', 'more'), 'junction');
  assert.throws(() => copyOut(profile, READABLE.local, to), /links are not followed/);
  assert.equal(existsSync(join(to, 'IndexedDB', 'id_rsa')) || existsSync(join(to, 'Local Storage', 'leveldb', 'more')), false);
});

test('#87: a folder that a killed Waymark left goes at the next import; that of a running one stays', async t => {
  const root = temp(t), dead = join(root, 'waymark-import-999999999-abc'), own = await scratchFolder(root);
  put(join(dead, 'source', 'Bookmarks'), 'x');
  const next = await scratchFolder(root);
  assert.deepEqual([existsSync(dead), existsSync(own.folder), existsSync(next.folder)], [false, true, true]);
  await own.drop(); await next.drop();
  assert.deepEqual(readdirSync(root), []);
});

test('#87: the newest value of each key comes out of a LevelDB, half a record at its end does not', t => {
  assert.equal(unsnappy(Buffer.from([11, 0x08, 0x61, 0x62, 0x63, 0x11, 0x03])).toString(), 'abcabcabcab', 'a literal, then a copy that runs into what it writes');
  assert.throws(() => unsnappy(Buffer.from([4, 0x01, 0x09])), /damaged/);
  const folder = join(temp(t), 'db'), crc = (data: Buffer) => { let value = 0xffffffff; for (const byte of data) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0x82f63b78 : value >>> 1; } value = ~value >>> 0; return (((value >>> 15) | (value << 17)) + 0xa282ead8) >>> 0; };
  const record = (body: Buffer) => { const head = Buffer.alloc(7); head.writeUInt32LE(crc(Buffer.concat([Buffer.from([1]), body]))); head.writeUInt16LE(body.length, 4); head[6] = 1; return Buffer.concat([head, body]); };
  const batch = (sequence: number, ...ops: Array<[string, string?]>) => { const head = Buffer.alloc(12); head.writeBigUInt64LE(BigInt(sequence)); head.writeUInt32LE(ops.length, 8); return record(Buffer.concat([head, ...ops.map(([key, value]) => Buffer.concat([Buffer.from([value === undefined ? 0 : 1, key.length]), Buffer.from(key), ...(value === undefined ? [] : [Buffer.from([value.length]), Buffer.from(value)])]))])); };
  put(join(folder, 'CURRENT'), 'MANIFEST-000002\n');
  put(join(folder, 'MANIFEST-000002'), record(Buffer.from([2, 3])));
  put(join(folder, '000001.log'), batch(1, ['stale', 'from a log that is done']));
  put(join(folder, '000003.log'), Buffer.concat([batch(5, ['a', 'old'], ['b', 'x'], ['c', 'y']), batch(8, ['a', 'new'], ['b'])]));
  assert.deepEqual([...readLevelDb(folder)].map(([key, value]) => [key, value.toString()]), [['a', 'new'], ['c', 'y']]);
  appendFileSync(join(folder, '000003.log'), batch(10, ['a', 'half']).subarray(0, 14));
  assert.equal(readLevelDb(folder).get('a')?.toString(), 'new');
  put(join(folder, 'CURRENT'), '../../../etc/passwd');
  assert.throws(() => readLevelDb(folder), /names no manifest/);
});

test('#87: site storage in one SQLite file is read with what is only in its -wal, for the named sites and nobody else', t => {
  const folder = temp(t), text = (value: string) => `x'${Buffer.concat([Buffer.from([1]), Buffer.from(value, 'latin1')]).toString('hex')}'`, wide = (value: string) => Buffer.concat([Buffer.from([0]), Buffer.from(value, 'utf16le')]), long = wide('值'.repeat(500));
  withWal(join(folder, 'LocalStorage'), `CREATE TABLE maps(row_id INTEGER PRIMARY KEY, storage_key BLOB NOT NULL); CREATE TABLE map_entries(map_id INTEGER, value_compression_type INTEGER, key BLOB, value BLOB, PRIMARY KEY(map_id, key));
    INSERT INTO maps VALUES(1, 'https://shop.example/'), (2, 'https://other.example/'), (3, 'https://shop.example/^0https://top.example'), (4, 'chrome-extension://abc/')`,
  `INSERT INTO map_entries VALUES(1, 0, ${text('token')}, ${text('v1')}), (1, ${zstdCompressSync ? 1 : 0}, x'${wide('名').toString('hex')}', x'${(zstdCompressSync?.(long) ?? long).toString('hex')}'), (2, 0, ${text('token')}, ${text('no')}), (3, 0, ${text('token')}, ${text('no')})`);
  assert.deepEqual(readLocalStorage(folder, ['shop.example']), [{ origin: 'https://shop.example', items: [['名', '值'.repeat(500)], ['token', 'v1']] }]);
  withWal(join(folder, 'SessionStorage'), 'CREATE TABLE session_metadata(session_id TEXT, storage_key BLOB, map_id INTEGER); CREATE TABLE map_entries(map_id INTEGER, value_compression_type INTEGER, key BLOB, value BLOB)',
    `INSERT INTO session_metadata VALUES('a', 'https://shop.example/', 3), ('b', 'https://shop.example/', 7); INSERT INTO map_entries VALUES(3, 0, 'step', x'31003000'), (7, 0, 'step', x'32003000')`);
  assert.deepEqual(readSessionStorage(folder, ['shop.example']), [{ origin: 'https://shop.example', items: [['step', '20']] }], 'the tab that was opened last');
  assert.throws(() => { const db = new DatabaseSync(join(folder, 'SessionStorage')); db.exec('UPDATE map_entries SET value_compression_type = 9'); db.close(); readDomStorage(join(folder, 'SessionStorage'), () => true); }, /not known here/);
});

test('#87: the folders of IndexedDB say of which site they are', t => {
  const profile = temp(t);
  for (const name of ['https_shop.example_0.indexeddb.leveldb', 'https_shop.example_0.indexeddb.blob', 'https_a.shop.example_8443', 'http_[__1]_80.indexeddb.leveldb', 'https_notshop.example_0.indexeddb.leveldb', 'chrome-extension_abc_0.indexeddb.leveldb', '..']) if (name !== '..') mkdirSync(join(profile, 'IndexedDB', name), { recursive: true });
  assert.deepEqual([...databaseFolders(profile, ['shop.example'])], [['https://a.shop.example:8443', ['IndexedDB/https_a.shop.example_8443']], ['https://shop.example', ['IndexedDB/https_shop.example_0.indexeddb.blob', 'IndexedDB/https_shop.example_0.indexeddb.leveldb']]]);
  assert.equal(databaseFolders(join(profile, 'none'), ['shop.example']).size, 0);
});

test('#87: bookmarks go into a folder of their own, once, and scripts stay behind', () => {
  const link = (name: string, url: string) => ({ type: 'url', name, url, id: '9', guid: 'g', date_added: '13400000000000000' }), folder = (name: string, ...children: unknown[]) => ({ type: 'folder', name, id: '1', children });
  const source = JSON.stringify({ version: 1, checksum: 'x', roots: { bookmark_bar: folder('Bar', link('Shop', 'https://shop.example/'), folder('Work', link('Wiki', 'https://wiki.example/a'), link('Run', 'javascript:alert(1)')), folder('Empty')), other: folder('Other', link('Mine', 'https://mine.example/')) } });
  const target = JSON.stringify({ version: 1, checksum: 'y', roots: { bookmark_bar: folder('Bar', link('Mine too', 'https://mine.example/')), other: { ...folder('Other'), id: '41' }, synced: folder('Mobile') } });
  const first = mergeBookmarks(source, target, 'Chrome — Default', () => true), merged = JSON.parse(first.text);
  assert.deepEqual([first.added, first.known, first.left], [2, 1, 1]);
  assert.equal(merged.checksum, undefined, 'the browser makes its own');
  assert.equal(merged.roots.bookmark_bar.children[0].name, 'Mine too', 'what is there stays');
  const [into] = merged.roots.other.children;
  assert.deepEqual([into.name, into.children.map(({ name }: { name: string }) => name), into.children[1].children[0].url], ['Chrome — Default', ['Shop', 'Work'], 'https://wiki.example/a']);
  const ids: string[] = [], walk = (node: { id: string; children?: never[] }) => { ids.push(node.id); node.children?.forEach(walk); };
  walk(into);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every(id => Number(id) > 41));
  const again = mergeBookmarks(source, first.text, 'Chrome — Default', () => true);
  assert.deepEqual([again.added, again.known, JSON.parse(again.text).roots.other.children.length], [0, 3, 1]);
  const none = mergeBookmarks(source, undefined, 'Chrome — Default', address => address.includes('wiki'));
  assert.deepEqual([none.added, Object.keys(JSON.parse(none.text).roots).sort()], [1, ['bookmark_bar', 'other', 'synced']]);
});

const HISTORY = `CREATE TABLE urls(id INTEGER PRIMARY KEY AUTOINCREMENT, url LONGVARCHAR, title LONGVARCHAR, visit_count INTEGER DEFAULT 0 NOT NULL, typed_count INTEGER DEFAULT 0 NOT NULL, last_visit_time INTEGER NOT NULL, hidden INTEGER DEFAULT 0 NOT NULL);
  CREATE TABLE visits(id INTEGER PRIMARY KEY AUTOINCREMENT, url INTEGER NOT NULL, visit_time INTEGER NOT NULL, from_visit INTEGER, transition INTEGER DEFAULT 0 NOT NULL, segment_id INTEGER, visit_duration INTEGER DEFAULT 0 NOT NULL`;
test('#87: history is added with what is only in the -wal, to the microsecond, and a second time adds nothing', t => {
  const root = temp(t), source = join(root, 'source'), target = join(root, 'target');
  withWal(source, `${HISTORY})`, `INSERT INTO urls VALUES(1, 'https://shop.example/', 'Shop', 2, 1, 13442667043087203, 0), (2, 'https://wiki.example/', 'Wiki', 1, 0, 13442667043087205, 0), (3, 'https://frame.example/', '', 1, 0, 13442667043087206, 0);
    INSERT INTO visits(url, visit_time, transition) VALUES(1, 13442667043087201, 805306369), (1, 13442667043087203, 805306368), (2, 13442667043087205, 805306368), (3, 13442667043087206, 805306371)`);
  // A newer browser, with a column that it does not leave empty.
  const db = new DatabaseSync(target);
  db.exec(`${HISTORY}, app_id TEXT NOT NULL); INSERT INTO urls VALUES(7, 'https://shop.example/', 'My shop', 1, 0, 13442667043087201, 0); INSERT INTO visits(url, visit_time, transition, app_id) VALUES(7, 13442667043087201, 805306368, 'mine')`);
  db.close();
  assert.deepEqual(mergeHistory(source, target, address => !address.includes('wiki')), { pages: 0, visits: 1 });
  assert.deepEqual(mergeHistory(source, target, () => true), { pages: 1, visits: 1 });
  assert.deepEqual(mergeHistory(source, target, () => true), { pages: 0, visits: 0 });
  const after = new DatabaseSync(target), rows = (sql: string) => after.prepare(sql).all().map(row => Object.values(row as object));
  assert.deepEqual(rows('SELECT url, title, visit_count, CAST(last_visit_time AS TEXT) FROM urls ORDER BY id'), [['https://shop.example/', 'My shop', 2, '13442667043087203'], ['https://wiki.example/', 'Wiki', 1, '13442667043087205']], 'and no page that was only inside another');
  after.close();
});

test('#87: a Firefox profile is in use while Firefox runs, not because a file is there', t => {
  assert.equal(firefoxLockHeld('/p', 'linux', { readLink: () => '127.0.1.1:+4711', alive: pid => pid !== 4711 }), false, 'it crashed');
  assert.equal(firefoxLockHeld('/p', 'linux', { readLink: () => '127.0.1.1:+4711', alive: () => true }), true);
  assert.equal(firefoxLockHeld('/p', 'linux', { readLink: () => { throw new Error('ENOENT'); } }), false);
  const profile = temp(t);
  assert.equal(firefoxLockHeld(profile, 'win32'), false);
  put(join(profile, 'parent.lock'), '');
  assert.equal(firefoxLockHeld(profile, 'win32'), false, 'left by a crash');
  assert.equal(firefoxLockHeld(profile, 'win32', { open: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } }), true);
});

const python = { pythonFallback: process.platform === 'win32' ? 'python' : 'python3' };
const sourceOf = (over: Partial<DiscoveredSource>): DiscoveredSource => ({ browser: 'chrome', profile: 'Default', displayName: 'x', family: 'chromium', channel: 'sqlite', encryption: 'secret-service', locked: false, cookieDb: '', profileDir: '', userDataDir: '', ...over });

test('#87: cookies that are only in the -wal are read', async t => {
  const cookieDb = join(temp(t), 'cookies.sqlite'), columns = '(host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, lastAccessed)';
  withWal(cookieDb, `CREATE TABLE moz_cookies${columns}; INSERT INTO moz_cookies VALUES('.a.example', 'old', '1', '/', 4000000000, 1, 0, 0, 0)`, "INSERT INTO moz_cookies VALUES('.a.example', 'sid', '2', '/', 4000000000, 1, 0, 0, 0)");
  const before = state(join(cookieDb, '..')), { cookies } = await extractFromSource(sourceOf({ family: 'firefox', cookieDb }), python);
  assert.deepEqual(cookies.map(({ name }) => name).sort(), ['old', 'sid']);
  assert.equal(state(join(cookieDb, '..')), before);
});

test('#87: on Linux each cookie is opened with the key it names: the one of the login keyring, or Chromium\'s own (secret-tool is a stand-in here)', async t => {
  const root = temp(t), cookieDb = join(root, 'Cookies'), db = new DatabaseSync(cookieDb);
  const seal = (prefix: string, password: string, value: string) => { const cipher = createCipheriv('aes-128-cbc', pbkdf2Sync(password, 'saltysalt', 1, 16, 'sha1'), Buffer.alloc(16, 0x20)); return Buffer.concat([Buffer.from(prefix), cipher.update(value), cipher.final()]); };
  db.exec('CREATE TABLE cookies(host_key, name, encrypted_value BLOB, path, expires_utc, is_secure, is_httponly, samesite, last_access_utc, value)');
  const add = db.prepare("INSERT INTO cookies VALUES('.a.example', ?, ?, '/', 0, 1, 0, 0, 0, '')");
  add.run('fixed', seal('v10', 'peanuts', 'one')); add.run('ring', seal('v11', 'from the keyring', 'two')); add.run('empty', seal('v11', '', 'three'));
  db.close();
  const asked = join(root, 'asked'), tool = join(root, 'secret_tool.py');
  put(tool, `import sys\nopen(${JSON.stringify(asked)}, "a").write(" ".join(sys.argv[1:]) + "\\n")\nif sys.argv[1:] == ["lookup", "application", "brave"]: print("from the keyring")\nelse: sys.exit(1)\n`);
  const read = async (browser: string, secretTool: string[]) => { const { cookies, warnings } = await extractFromSource(sourceOf({ browser, cookieDb }), { ...python, host: { platform: 'linux', secretTool } }); return [Object.fromEntries(cookies.map(({ name, value }) => [name, value])), warnings] as const; };
  assert.deepEqual(await read('brave', [python.pythonFallback, tool]), [{ fixed: 'one', ring: 'two', empty: 'three' }, []]);
  assert.equal(readFileSync(asked, 'utf8').trim(), 'lookup application brave');
  const [without, why] = await read('chrome', [python.pythonFallback, tool]);
  assert.deepEqual(without, { fixed: 'one', empty: 'three' }, 'and no noise for the one that cannot be opened');
  assert.match(why.join(), /2 cookie\(s\) are sealed with the login keyring and cannot be read: the login keyring has no key of this browser/);
  assert.match((await read('chrome', ['no-such-secret-tool']))[1].join(), /secret-tool is not installed/);
});
