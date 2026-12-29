import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import fs, { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { LEFT_OUT, RESTORE_LIMITS } from '../src/browser/backup/archiveSpec.js';
import { createBackup } from '../src/browser/backup/exporter.js';
import { restoreBackup } from '../src/browser/backup/restorer.js';
import { ZipReader, ZipWriter } from '../src/core/archive/zip.js';
import { ProfileStore } from '../src/core/profileStore.js';
import type { KeyBackend } from '../src/core/secrets/keyBackends.js';
import { rotateKeys } from '../src/core/secrets/KeyRotation.js';
import { useSecretStore } from '../src/core/secrets/instance.js';
import { SecretStore } from '../src/core/secrets/SecretStore.js';
import { revealSettings, saveSettings } from '../src/core/secrets/settingsSecrets.js';
import { statePlaces } from '../src/core/state/inventory.js';
import { STATE_REGISTRY } from '../src/core/state/registry.js';
import { WaymarkError } from '../src/errors.js';
import { fakeSecretStore } from './fixtures/secretStores.js';
import { removeDir } from './fixtures/removeDir.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const PASSPHRASE = 'correct horse battery';

function put(file: string, content: string | Buffer) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); }
function table(file: string, sql: string) { mkdirSync(dirname(file), { recursive: true }); const db = new DatabaseSync(file); db.exec(sql); db.close(); }

/** One Waymark instance: its data folder and the key store of "its" computer. */
function instance(t: TestContext, keys = 'os-keys') {
  const root = mkdtempSync(join(tmpdir(), 'wm-116-'));
  t.after(() => removeDir(root));
  const data = join(root, 'data'), profile = join(data, 'profile');
  const { store } = fakeSecretStore(data, join(root, keys));
  useSecretStore(store);
  const config = { settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: profile } };
  return { root, data, profile, store, config };
}

function populate(lab: ReturnType<typeof instance>) {
  const { data, profile, store } = lab;
  mkdirSync(data, { recursive: true });
  saveSettings(store, join(data, 'settings.json'), { profiles: { shop: { proxy: 'http://u:pw-secret-1@127.0.0.1:7890', userDataDir: join(profile, 'profiles', 'shop') }, jp: {} } });
  const records = new ProfileStore(join(data, 'profiles.sqlite')); records.register('shop', { group: 'eu' }); records.close();
  table(join(data, 'tasks/schedules-abc.sqlite'), 'CREATE TABLE plans(id); INSERT INTO plans VALUES(1),(2)');
  put(join(data, 'skills/order/SKILL.md'), '# order');
  table(join(profile, 'Default/Network/Cookies'), "CREATE TABLE cookies(name); INSERT INTO cookies VALUES('sid')");
  put(join(profile, 'Default/Local Storage/leveldb/000003.log'), 'local storage');
  put(join(profile, 'Default/Local Storage/leveldb/LOCK'), '');
  // Chrome 159 keeps all sites' Local Storage in this one file (#123).
  table(join(profile, 'Default/LocalStorage'), "CREATE TABLE items(name); INSERT INTO items VALUES('theme')");
  mkdirSync(join(profile, 'Default/Cache/Cache_Data'), { recursive: true });
  // 100 MB of cache, which no backup takes.
  writeFileSync(join(profile, 'Default/Cache/Cache_Data/data_1'), ''); truncateSync(join(profile, 'Default/Cache/Cache_Data/data_1'), 100 * 1024 * 1024);
  put(join(profile, 'persona.json'), '{"seed":"x"}');
  store.write(join(profile, 'profiles/shop/waymark-session-cookies.enc'), 'session-cookies', '[{"name":"sid","value":"cookie-secret-2"}]');
  // A key that WAYMARK_KEY_BACKEND=file would keep beside the sealed files.
  put(join(data, 'secrets/0123456789abcdef.key'), 'plain-key-bytes-3');
}

const everything = (file: string) => { const zip = new ZipReader(file, RESTORE_LIMITS); try { return zip.entries.map(entry => [entry.name, zip.data(entry)] as const); } finally { zip.close(); } };
const refused = (pattern: RegExp) => (error: unknown) => error instanceof WaymarkError && pattern.test(error.message);

test('#116 a backup leaves out caches, locks and keys, and holds no password or key in plain text', t => {
  const lab = instance(t); populate(lab);
  for (const passphrase of [undefined, PASSPHRASE]) {
    const file = join(lab.root, `backup-${passphrase ? 'portable' : 'local'}.zip`);
    const result = createBackup(lab.config, file, passphrase ? { passphrase } : {});
    const entries = everything(file), names = entries.map(([name]) => name);
    assert.ok(names.includes('profile/default/Default/Network/Cookies') && names.includes('profile/default/Default/LocalStorage') && names.includes('skills/order/SKILL.md') && names.includes('data/profiles.sqlite'), names.join(', '));
    assert.deepEqual(names.filter(name => /Cache|LOCK|\.key$/.test(name)), []);
    assert.ok(readFileSync(file).length < 1024 * 1024, 'the 100 MB cache stayed out');
    for (const [name, content] of entries) assert.doesNotMatch(content.toString('latin1'), /pw-secret-1|cookie-secret-2|plain-key-bytes-3/, name);
    assert.equal(names.includes('data/secrets/keyring.json'), !passphrase, 'the key list is only in a backup for this machine');
    assert.equal(result.signed, true);
  }
  assert.throws(() => createBackup(lab.config, join(lab.root, 'short.zip'), { passphrase: 'short' }), /at least 12/);
});

test('#116 a portable backup opens on another computer: profiles, secrets and cookie copies come back under its own key', t => {
  const from = instance(t, 'keys-a'); populate(from);
  const file = join(from.root, 'portable.zip');
  createBackup(from.config, file, { passphrase: PASSPHRASE });
  const to = instance(t, 'keys-b');
  mkdirSync(to.profile, { recursive: true });
  put(join(to.data, 'settings.json'), '{"profiles":{"other":{}}}');

  const dry = restoreBackup(to.config, file, { passphrase: PASSPHRASE, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.units.some(unit => unit.place === join(to.data, 'settings.json') && unit.replaces));
  assert.deepEqual(JSON.parse(readFileSync(join(to.data, 'settings.json'), 'utf8')), { profiles: { other: {} } }, 'a dry run changes nothing');

  assert.throws(() => restoreBackup(to.config, file, { passphrase: 'wrong passphrase!' }), refused(/passphrase is wrong/));
  assert.throws(() => restoreBackup(to.config, file, {}), refused(/give its passphrase/));
  const done = restoreBackup(to.config, file, { passphrase: PASSPHRASE });
  assert.ok(done.restored > 4 && done.sealed === 2, JSON.stringify(done));
  const settings = JSON.parse(readFileSync(join(to.data, 'settings.json'), 'utf8'));
  assert.deepEqual(Object.keys(settings.profiles).sort(), ['jp', 'shop']);
  assert.equal(settings.profiles.shop.userDataDir, undefined, "the other computer's folder stays behind");
  assert.equal(revealSettings(() => to.store, settings, 'settings').profiles.shop.proxy, 'http://u:pw-secret-1@127.0.0.1:7890');
  assert.match(String(to.store.read(join(to.profile, 'profiles/shop/waymark-session-cookies.enc'), 'session-cookies')), /cookie-secret-2/);
  const records = new ProfileStore(join(to.data, 'profiles.sqlite'));
  assert.equal(records.get('shop')?.group, 'eu'); records.close();
  assert.deepEqual(readdirSync(to.data).filter(name => name.includes('.restore')), []);
});

test('#116 a backup for this computer does not open on another one', t => {
  const from = instance(t, 'keys-a'); populate(from);
  const file = join(from.root, 'local.zip');
  createBackup(from.config, file);
  const to = instance(t, 'keys-b');
  to.store.write(join(to.data, 'secrets/settings.enc'), 'settings', '{"values":{}}');
  assert.throws(() => restoreBackup(to.config, file, { dryRun: true }), refused(/another computer/));
  useSecretStore(from.store);
  assert.equal(restoreBackup(from.config, file, { dryRun: true }).mode, 'local');
});

/** The archive with one entry changed in place: same length, so every offset still holds. */
function patched(file: string, out: string, from: string, to: string | Buffer, also?: (bytes: Buffer) => void) {
  const bytes = readFileSync(file);
  let at = bytes.indexOf(from);
  while (at >= 0) { (typeof to === 'string' ? Buffer.from(to) : to).copy(bytes, at); at = bytes.indexOf(from, at + 1); }
  also?.(bytes);
  writeFileSync(out, bytes);
  return out;
}

test('#116 a backup with an entry outside its folder, a link, a bomb or a changed entry is refused, and nothing changes', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file, { passphrase: PASSPHRASE });
  const before = readFileSync(join(lab.data, 'settings.json'), 'utf8');
  const climb = patched(file, join(lab.root, 'climb.zip'), 'skills/order/SKILL.md', 'skills/../../../xy.md');
  assert.throws(() => restoreBackup(lab.config, climb, { passphrase: PASSPHRASE }), refused(/outside the folder/));

  const linked = join(lab.root, 'link.zip'), zip = new ZipWriter(linked);
  zip.add('skills/a/SKILL.md', Buffer.from('x')); zip.close();
  const bytes = readFileSync(linked), central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE((0o120777 << 16) >>> 0, central + 38); writeFileSync(linked, bytes);
  assert.throws(() => restoreBackup(lab.config, linked, { passphrase: PASSPHRASE }), refused(/is a link/));

  // Packed here, since the writer stores what packs this well as it is.
  const bomb = join(lab.root, 'bomb.zip'), writer = new ZipWriter(bomb), big = Buffer.alloc(8 * 1024 * 1024);
  writer.add('skills/a/big', deflateRawSync(big), { compress: false }); writer.close();
  const liar = readFileSync(bomb), table = liar.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  for (const at of [8, table + 10]) { liar.writeUInt16LE(8, at); liar.writeUInt32LE(crc32(big), at + 6); liar.writeUInt32LE(big.length, at + 14); }
  writeFileSync(bomb, liar);
  assert.throws(() => restoreBackup(lab.config, bomb, { passphrase: PASSPHRASE }), refused(/zip bomb/));
  liar.writeUInt32LE(100, table + 24); liar.writeUInt32LE(100, 22); writeFileSync(bomb, liar);
  assert.throws(() => restoreBackup(lab.config, bomb, { passphrase: PASSPHRASE }), refused(/inflates to more than it claims|manifest/));

  // One byte of a sealed entry, which is stored as it is, flipped where it lies in the file.
  const reader = new ZipReader(file, RESTORE_LIMITS), sealed = reader.entries.find(entry => entry.name.startsWith('sealed/'))!; reader.close();
  const changed = patched(file, join(lab.root, 'changed.zip'), 'unused-needle', '', bytes => { bytes[sealed.offset + 30 + sealed.name.length + 20] ^= 0xff; });
  assert.throws(() => restoreBackup(lab.config, changed, { passphrase: PASSPHRASE }), refused(/not what the backup was made with|checksum/));
  assert.equal(readFileSync(join(lab.data, 'settings.json'), 'utf8'), before);
  assert.deepEqual(readdirSync(lab.data).filter(name => name.includes('.restore')), []);
});

test('#116 an I/O failure half way puts everything back; when that fails too the old files are kept aside and named', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file, { passphrase: PASSPHRASE });
  put(join(lab.data, 'skills/order/SKILL.md'), '# changed since');
  saveSettings(lab.store, join(lab.data, 'settings.json'), { profiles: { later: {} } });
  const before = [readFileSync(join(lab.data, 'settings.json'), 'utf8'), readFileSync(join(lab.data, 'skills/order/SKILL.md'), 'utf8')];
  const real = (from: string, to: string) => { const { renameSync } = createRequire(import.meta.url)('node:fs') as typeof import('node:fs'); renameSync(from, to); };
  let calls = 0;
  const failing = (from: string, to: string) => { if (++calls === 6) throw new Error('disk gone'); real(from, to); };
  assert.throws(() => restoreBackup(lab.config, file, { passphrase: PASSPHRASE, rename: failing }), refused(/disk gone.*put back/s));
  assert.deepEqual([readFileSync(join(lab.data, 'settings.json'), 'utf8'), readFileSync(join(lab.data, 'skills/order/SKILL.md'), 'utf8')], before);
  const leftovers = (folder: string) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.includes('.restore'));
  assert.deepEqual(leftovers(lab.data), []);

  calls = 0;
  const broken = (from: string, to: string) => { if (++calls >= 6) throw new Error('disk gone'); real(from, to); };
  assert.throws(() => restoreBackup(lab.config, file, { passphrase: PASSPHRASE, rename: broken }), (error: unknown) =>
    error instanceof WaymarkError && /putting everything back failed too/.test(error.message) && Array.isArray(error.data.keptAside) && (error.data.keptAside as string[]).length > 0);
  assert.ok(leftovers(lab.data).some(name => /\.restore-rollback-/.test(name)));
});

test('#116 restore waits until Waymark has stopped; a dry run does not', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file);
  put(join(lab.profile, 'waymark-userdata.lock'), JSON.stringify({ pid: process.ppid, processStartTime: '', startedAt: '' }));
  assert.throws(() => restoreBackup(lab.config, file), refused(/Waymark is running/));
  assert.equal(restoreBackup(lab.config, file, { dryRun: true }).dryRun, true);
  assert.equal(existsSync(join(lab.data, 'settings.json')), true);
});

// ----- what a backup is for: the day the data is gone -----

const proxyOf = ({ data, store }: ReturnType<typeof instance>) => revealSettings(() => store, JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8')), 'settings').profiles.shop.proxy;
const cookiesOf = ({ profile, store }: ReturnType<typeof instance>, name: string) => String(store.read(join(profile, 'profiles', name, 'waymark-session-cookies.enc'), 'session-cookies'));

/** Files an entry of the registry stands for, where its pattern names a folder. */
const INSIDE: Record<string, string[]> = {
  assistant: ['assistant/index.json', 'assistant/c_0123456789ab/conversation.json', 'assistant/c_0123456789ab/p3.json'],
  secrets: ['secrets/keyring.json'], sync: ['sync/computer.json', 'sync/places.json'], extensions: [`extensions/${'a'.repeat(32)}/manifest.json`, `extensions/${'a'.repeat(32)}/.waymark.json`],
  'plaza/packages': ['plaza/packages/acme.shop/0123456789abcdef/waymark-package.json'], 'recipes/local': ['recipes/local/mine/recipe.json'], '*': ['mine/SKILL.md', 'mine/data/Cache/list.txt']
};

test('everything that the list of stored things calls missed when it is gone is in a backup, or is left out by name with the reason', t => {
  const lab = instance(t); populate(lab);
  const places = statePlaces(lab.config), wanted: string[] = [], base = { data: places.data, records: places.records, tasks: places.tasks, audit: places.audit, skills: places.skills, downloads: places.downloads, profile: places.profiles.default };
  for (const { id, area, files } of STATE_REGISTRY.filter(({ keep }) => keep === 'must')) for (const pattern of files) {
    if (Object.hasOwn(LEFT_OUT, `${id}: ${pattern}`)) continue;
    for (const path of INSIDE[pattern] ?? [pattern.replaceAll('*', 'a1')]) {
      const file = join(base[area], ...path.split('/'));
      if (!existsSync(file)) {
        if (/\.(enc|bin)$/.test(path)) lab.store.write(file, path.endsWith('nodes.enc') ? 'pool-nodes' : path.endsWith('.bin') ? 'login-vault' : 'session-cookies', '{}');
        else if (path.endsWith('.sqlite') || path.endsWith('Cookies')) table(file, 'CREATE TABLE kept(id)');
        else put(file, '{}');
      }
      wanted.push(`${area === 'profile' ? 'profile/default' : area}/${path}`);
    }
  }
  const file = join(lab.root, 'all.zip');
  assert.deepEqual(createBackup(lab.config, file).skipped, []);
  const names = everything(file).map(([name]) => name);
  assert.deepEqual(wanted.filter(name => !names.includes(name)), []);
  // A reason for something that is no longer there would hide the next thing that is missing.
  for (const left of Object.keys(LEFT_OUT)) assert.ok(STATE_REGISTRY.some(({ id, files, keep }) => keep === 'must' && files.some(pattern => `${id}: ${pattern}` === left)), left);
});

test('#423 dialogue, receipts and sealed provider settings travel together in a portable backup', t => {
  const from = instance(t, 'keys-a'), to = instance(t, 'keys-b');
  populate(from);
  const settings = JSON.stringify({ version: 1, connections: [{ key: 'fixture-provider-secret' }], current: null });
  from.store.write(join(from.data, 'secrets/assistant.enc'), 'settings', settings);
  for (const path of INSIDE.assistant) put(join(from.data, path), JSON.stringify({ path }));
  const archive = join(from.root, 'assistant.zip');
  createBackup(from.config, archive, { passphrase: PASSPHRASE });
  for (const [path, content] of everything(archive)) assert.ok(!content.includes('fixture-provider-secret'), path);
  restoreBackup(to.config, archive, { passphrase: PASSPHRASE });
  for (const path of INSIDE.assistant) assert.equal(readFileSync(join(to.data, path), 'utf8'), JSON.stringify({ path }));
  assert.ok(to.store.read(join(to.data, 'secrets/assistant.enc'), 'settings') === settings);
});

test('a settings file of another name is in a backup too, and comes back under the name that is read here', t => {
  const from = instance(t, 'keys-a'); from.config.settingsFile = join(from.data, 'office.json');
  put(join(from.data, 'settings.json'), '{"profiles":{"old":{}}}');
  saveSettings(from.store, from.config.settingsFile, { profiles: { shop: { proxy: 'http://u:pw-secret-1@127.0.0.1:7890', userDataDir: join(from.root, 'elsewhere') } } });
  const file = join(from.root, 'office.zip');
  createBackup(from.config, file, { passphrase: PASSPHRASE });
  const to = instance(t, 'keys-b');
  restoreBackup(to.config, file, { passphrase: PASSPHRASE });
  assert.equal(proxyOf(to), 'http://u:pw-secret-1@127.0.0.1:7890');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(to.data, 'settings.json'), 'utf8')).profiles.shop), ['proxy'], "the other computer's folder stays behind");
});

/** The next process on the same data: it knows no key but those its key store gives it. */
function nextStart(lab: ReturnType<typeof instance>, backends?: KeyBackend[]) {
  const store = backends ? new SecretStore(join(lab.data, 'secrets'), { preferred: () => undefined, backends }) : fakeSecretStore(lab.data, join(lab.root, 'os-keys')).store;
  useSecretStore(store);
  return { ...lab, store };
}

test('a backup for this computer opens on it after the whole data folder is gone', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'local.zip');
  createBackup(lab.config, file);
  removeDir(lab.data);
  const empty = nextStart(lab);
  assert.equal(restoreBackup(empty.config, file, { dryRun: true }).mode, 'local');
  // A start with the empty folder has made a key of its own since, and sealed something with it.
  empty.store.write(join(lab.profile, 'profiles/later/waymark-session-cookies.enc'), 'session-cookies', '[{"name":"later"}]');
  restoreBackup(nextStart(lab).config, file);
  const now = nextStart(lab);
  assert.equal(proxyOf(now), 'http://u:pw-secret-1@127.0.0.1:7890');
  assert.match(cookiesOf(now, 'shop'), /cookie-secret-2/);
  assert.match(cookiesOf(now, 'later'), /later/, 'what was sealed since then opens as before');
});

test('so it does after the key was changed, where the list of keys holds them wrapped; where the key store has dropped the key, the refusal says that', t => {
  // Windows keeps no key: it wraps it for this user, and the wrapped key is in the list.
  const wrapping: KeyBackend[] = [{ name: 'os-dpapi', unusable: () => undefined, remove: () => undefined, store: (_id, key) => Buffer.from(key).reverse().toString('base64'), load: (_id, wrapped) => wrapped ? Buffer.from(wrapped, 'base64').reverse() : undefined }];
  const lab = nextStart(instance(t), wrapping), file = join(lab.root, 'wrapped.zip');
  populate(lab);
  createBackup(lab.config, file);
  rotateKeys(lab.store);
  lab.store.write(join(lab.profile, 'profiles/later/waymark-session-cookies.enc'), 'session-cookies', '[{"name":"later"}]');
  restoreBackup(nextStart(lab, wrapping).config, file);
  const now = nextStart(lab, wrapping);
  assert.equal(proxyOf(now), 'http://u:pw-secret-1@127.0.0.1:7890');
  assert.match(cookiesOf(now, 'later'), /later/);

  const other = nextStart(instance(t)), dropped = join(other.root, 'dropped.zip');
  populate(other);
  createBackup(other.config, dropped);
  rotateKeys(other.store);
  assert.throws(() => restoreBackup(nextStart(other).config, dropped), refused(/is missing from os-libsecret/));
  assert.equal(proxyOf(nextStart(other)), 'http://u:pw-secret-1@127.0.0.1:7890', 'nothing was changed');
});

/** What a process that is killed leaves of its writes: they are in the journal beside the database, not in it. */
function killedWhileWriting(file: string, sql: string) {
  const kept = `${file}.kept`, db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ${sql}`);
  for (const end of ['', '-wal']) copyFileSync(file + end, kept + end);
  db.close();
  for (const end of ['', '-wal']) { copyFileSync(kept + end, file + end); rmSync(kept + end); }
}

test('a restore puts no database beside the journal of the one it replaces, and a failed restore puts the journal back', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'b.zip'), records = join(lab.data, 'profiles.sqlite');
  const groups = () => { const db = new DatabaseSync(records); try { return db.prepare('SELECT name FROM profile_groups ORDER BY name').all().map(row => row.name); } finally { db.close(); } };
  createBackup(lab.config, file, { passphrase: PASSPHRASE });
  killedWhileWriting(records, "INSERT INTO profile_groups(name, created_at) VALUES('later', '')");
  lab.store.write = () => { throw new Error('the key store is locked'); };
  assert.throws(() => restoreBackup(lab.config, file, { passphrase: PASSPHRASE }), refused(/locked.*put back/s));
  delete (lab.store as Partial<SecretStore>).write;
  copyFileSync(records, `${records}.kept`); copyFileSync(`${records}-wal`, `${records}.kept-wal`);
  assert.deepEqual(groups(), ['eu', 'later'], 'as it was');
  copyFileSync(`${records}.kept`, records); copyFileSync(`${records}.kept-wal`, `${records}-wal`);
  restoreBackup(lab.config, file, { passphrase: PASSPHRASE });
  assert.deepEqual(groups(), ['eu']);
  assert.deepEqual(readdirSync(lab.data).filter(name => name.includes('.restore')), []);
});

test('a restore puts the files of an account where Waymark looks for them with the settings it brings', t => {
  const lab = instance(t), far = join(lab.root, 'drive-d', 'shop'), file = join(lab.root, 'local.zip');
  Object.assign(lab.config.browser, { profilesRoot: join(lab.root, 'accounts') });
  const folderOf = (name: string) => statePlaces(lab.config).profiles[name], cookies = (name: string) => join(folderOf(name), 'Default/Network/Cookies');
  saveSettings(lab.store, lab.config.settingsFile, { profiles: { shop: { proxy: 'http://u:pw-secret-1@127.0.0.1:7890', userDataDir: far }, jp: {}, old: {} } });
  for (const name of ['shop', 'jp', 'old']) table(cookies(name), 'CREATE TABLE cookies(name)');
  // An account that was taken out of the settings: its folder is all there is of it.
  saveSettings(lab.store, lab.config.settingsFile, { profiles: { shop: { proxy: 'http://u:pw-secret-1@127.0.0.1:7890', userDataDir: far }, jp: {} } });
  createBackup(lab.config, file);
  for (const folder of ['data', 'drive-d', 'accounts']) removeDir(join(lab.root, folder));
  nextStart(lab);
  // Meanwhile somebody has made an account of the same name, with a folder elsewhere.
  put(lab.config.settingsFile, JSON.stringify({ profiles: { shop: { userDataDir: join(lab.root, 'drive-e') } } }));
  const { notes } = restoreBackup(lab.config, file);
  assert.deepEqual([folderOf('shop'), folderOf('jp'), folderOf('old'), notes], [far, join(lab.root, 'accounts', 'jp'), join(lab.root, 'accounts', 'old'), []]);
  assert.deepEqual(['shop', 'jp', 'old'].filter(name => !existsSync(cookies(name))), []);
  assert.equal(existsSync(join(lab.root, 'drive-e')), false);
});

test('a folder goes into a backup whole or not at all, and what is left out is named', t => {
  const lab = instance(t); populate(lab);
  // A name no archive holds: too long where a name may have only these characters, else one that Windows cannot have.
  const odd = join(lab.data, 'skills/order', process.platform === 'win32' ? join(...Array.from({ length: 8 }, () => 'long'.repeat(40))) : 'what?', 'notes.md');
  put(odd, 'mine');
  const file = join(lab.root, 'b.zip'), { skipped } = createBackup(lab.config, file);
  assert.match(skipped.join(), /^[^,]*order: Cannot add/);
  assert.deepEqual(everything(file).map(([name]) => name).filter(name => name.startsWith('skills/')), []);
  restoreBackup(lab.config, file);
  assert.deepEqual([existsSync(odd), existsSync(join(lab.data, 'skills/order/SKILL.md'))], [true, true]);
});

test('the storage of a browser that is open is copied again when the browser put its files together meanwhile', t => {
  const lab = instance(t); populate(lab);
  const store = join(lab.profile, 'Default/Local Storage/leveldb'), file = join(lab.root, 'b.zip'), real = fs.readFileSync;
  put(join(store, '000005.ldb'), 'old');
  let compactions = 1, next = 5;
  t.after(() => { fs.readFileSync = real; syncBuiltinESMExports(); });
  fs.readFileSync = ((path: string, ...rest: []) => {
    if (compactions && String(path).endsWith('000003.log')) { compactions--; rmSync(join(store, `00000${next}.ldb`)); writeFileSync(join(store, `00000${++next}.ldb`), 'new'); }
    return real(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  const inside = (archive: string) => everything(archive).map(([name]) => name).filter(name => name.includes('leveldb')).map(name => name.split('/').at(-1));
  assert.deepEqual(createBackup(lab.config, file).skipped, []);
  assert.deepEqual(inside(file), ['000003.log', '000006.ldb']);
  compactions = 3;
  const busy = createBackup(lab.config, join(lab.root, 'busy.zip'));
  assert.match(busy.skipped.join(), /Local Storage: (ENOENT|it changed while it was copied)/);
  assert.deepEqual(inside(busy.file), []);
});

test('a database whose browser was killed in the middle of a change goes in as it was before the change', t => {
  const lab = instance(t); populate(lab);
  const cookies = join(lab.profile, 'Default/Network/Cookies'), db = new DatabaseSync(cookies);
  db.exec("CREATE TABLE jar(value); WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO jar SELECT 'before' || printf('%0500d', i) FROM n");
  // More than the cache holds, so part of the change is in the file and the way back in the journal.
  db.exec("PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE jar SET value = 'after' || value");
  for (const end of ['', '-journal']) copyFileSync(cookies + end, `${cookies}.kept${end}`);
  db.exec('ROLLBACK'); db.close();
  for (const end of ['', '-journal']) copyFileSync(`${cookies}.kept${end}`, cookies + end);
  const file = join(lab.root, 'b.zip'), out = join(lab.root, 'out.sqlite');
  assert.deepEqual(createBackup(lab.config, file).skipped, []);
  writeFileSync(out, everything(file).find(([name]) => name === 'profile/default/Default/Network/Cookies')![1]);
  const copy = new DatabaseSync(out);
  try { assert.deepEqual({ ...copy.prepare("SELECT count(*) AS n, sum(value LIKE 'before%') AS before FROM jar").get() }, { n: 400, before: 400 }); } finally { copy.close(); }
});

test('one sealed file that does not open leaves the rest of a portable backup as it is; without the key there is none', t => {
  const lab = instance(t); populate(lab);
  put(join(lab.profile, 'profiles/jp/waymark-session-cookies.enc'), 'wmenc:v1:0123456789abcdef:AAAA');
  const file = join(lab.root, 'b.zip'), { skipped } = createBackup(lab.config, file, { passphrase: PASSPHRASE });
  assert.match(skipped.join(), /jp[\\/]waymark-session-cookies\.enc is not .* damaged/);
  const to = instance(t, 'keys-b');
  restoreBackup(to.config, file, { passphrase: PASSPHRASE });
  assert.match(cookiesOf(to, 'shop'), /cookie-secret-2/);
  removeDir(join(lab.root, 'os-keys'));
  assert.throws(() => createBackup(nextStart({ ...lab, root: join(lab.root, 'nowhere') }).config, join(lab.root, 'c.zip'), { passphrase: PASSPHRASE }), /is missing from os-libsecret/);
  assert.deepEqual(readdirSync(lab.root).filter(name => name.startsWith('c.zip')), []);
});

test('a backup holds more files than 65,535, begins entries beyond 4 GB, and takes back a file of zeros', t => {
  const lab = instance(t); populate(lab);
  put(join(lab.data, 'skills/order/reserved.bin'), Buffer.alloc(12_000_000));
  const file = join(lab.root, 'b.zip');
  createBackup(lab.config, file);
  restoreBackup(lab.config, file);
  assert.equal(readFileSync(join(lab.data, 'skills/order/reserved.bin')).length, 12_000_000);

  // The same writer and reader over memory, where 5 GB in front cost nothing.
  let size = 0;
  const parts = new Map<number, Buffer>(), small = Buffer.from('x');
  const at = (position: number, length: number) => {
    const found = [...parts].filter(([start, data]) => start < position + length && start + data.length > position).sort(([a], [b]) => a - b);
    return Buffer.concat(found.map(([start, data]) => data.subarray(Math.max(0, position - start), position + length - start)));
  };
  class Writer extends ZipWriter {
    at = this as unknown as { offset: number };
    protected override write(data: Buffer) { parts.set(this.at.offset, Buffer.from(data)); size = this.at.offset += data.length; }
    protected override settle() { /* no file */ }
  }
  class Reader extends ZipReader { protected override size() { return size; } protected override read(position: number, length: number) { return at(position, length); } }
  const far = new Writer(join(lab.root, 'far.zip'));
  far.at.offset = 5_000_000_000;
  for (let i = 0; i < 3; i++) far.add(`far/${i}`, Buffer.from(`content ${i}`));
  far.close();
  const back = new Reader(join(lab.root, 'far.zip'), RESTORE_LIMITS);
  assert.deepEqual(back.entries.map(entry => [entry.name, entry.offset >= 5_000_000_000, back.data(entry).toString()]), [0, 1, 2].map(i => [`far/${i}`, true, `content ${i}`]));
  back.close();

  const many = join(lab.root, 'many.zip'), writer = new ZipWriter(many);
  for (let i = 0; i < 70_000; i++) writer.add(`many/${i}`, small, { compress: false });
  writer.close();
  const reader = new ZipReader(many, RESTORE_LIMITS);
  assert.deepEqual([reader.entries.length, reader.data(reader.find('many/69999')!).toString()], [70_000, 'x']);
  reader.close();
});

test('`restore` works on the day it is needed for: the settings are damaged, or have a mistake Waymark does not start with', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-116-')), file = join(root, 'b.zip'), settings = join(root, 'data/electron-settings.json');
  t.after(() => removeDir(root));
  for (const name of ['default.json', 'electron.json']) put(join(root, 'config', name), readFileSync(join('config', name)));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(WAYMARK|AGENT_BROWSER)_/.test(name)));
  const cli = (...args: string[]) => {
    const { stdout, stderr } = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('src/browser/backup/cli.ts'), ...args], { cwd: root, env, encoding: 'utf8' });
    try { return JSON.parse(stdout) as { restored?: number; error?: string }; } catch { throw new Error(stderr || stdout); }
  };
  const good = JSON.stringify({ profiles: { shop: { label: 'Shop' }, jp: {} } });
  put(settings, good);
  put(join(root, 'data/electron-profile/profiles/shop/persona.json'), '{"seed":"x"}');
  assert.equal(cli('backup', file).error, undefined);
  for (const broken of [good.slice(0, 20), '', good.replace('"label":"Shop"', '"engine":"none"')]) {
    writeFileSync(settings, broken);
    rmSync(join(root, 'data/electron-profile/profiles/shop/persona.json'), { force: true });
    const { restored, error } = cli('restore', file);
    assert.deepEqual([error, Number(restored) > 1, readFileSync(settings, 'utf8'), existsSync(join(root, 'data/electron-profile/profiles/shop/persona.json'))], [undefined, true, good, true], broken);
  }
});

test('a backup of a later Waymark, which this one would not start with, is refused before it replaces anything', t => {
  const lab = instance(t); populate(lab);
  const file = join(lab.root, 'later.zip'), state = join(lab.profile, 'waymark-state.json');
  put(state, JSON.stringify({ version: 1, app: '99.0.0', formats: { exits: 99 }, upgrades: [] }));
  createBackup(lab.config, file);
  rmSync(state);
  for (const dryRun of [true, false]) assert.throws(() => restoreBackup(lab.config, file, { dryRun }), refused(/Waymark 99\.0\.0.*newer form \(Which account leaves through which node\)/));
  assert.equal(existsSync(state), false);
});

test('a folder without data of Waymark gives no backup', t => {
  const lab = instance(t), file = join(lab.root, 'b.zip');
  mkdirSync(lab.data, { recursive: true });
  assert.throws(() => createBackup(lab.config, file), (error: unknown) => error instanceof WaymarkError && error.message.includes(lab.data) && /nothing to back up/.test(error.message));
  assert.deepEqual(readdirSync(lab.root).filter(name => name.startsWith('b.zip')), []);
});
