import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LOCAL_UI_ACTOR, runAs } from '../src/audit/Actor.js';
import { extensionId } from '../src/browser/extensions/crxParser.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import { extensionLaunch, finishExtensionLaunch, lastExtensionLaunch } from '../src/browser/extensions/extensionLaunch.js';
import { checkAssignable, ExtensionStore } from '../src/browser/extensions/ExtensionStore.js';
import { loadConfig } from '../src/config.js';
import { ZipWriter } from '../src/core/archive/zip.js';
import { WaymarkError } from '../src/errors.js';
import { profileSettings } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const AGENT = { agent: 'claude-code', source: 'mcp-client', transport: 'mcp-http' } as const;
const MANIFEST = { manifest_version: 3, name: 'Hello', version: '1.0', background: { service_worker: 'sw.js' } };

function lab(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-120-'));
  t.after(() => removeDir(root));
  const config = { settingsFile: join(root, 'data', 'settings.json'), profiles: {} } as unknown as AppConfig;
  return { root, config, store: new ExtensionStore(config) };
}

function zip(file: string, files: Record<string, string | Buffer>): string {
  const writer = new ZipWriter(file);
  for (const [name, data] of Object.entries(files)) writer.add(name, Buffer.from(data));
  writer.close();
  return file;
}

const varint = (value: number): Buffer => { const out: number[] = []; while (value > 0x7f) { out.push((value & 0x7f) | 0x80); value = Math.floor(value / 128); } out.push(value); return Buffer.from(out); };
const field = (number: number, body: Buffer) => Buffer.concat([varint(number * 8 + 2), varint(body.length), body]);

/** A CRX3 package as the Chrome Web Store makes them, signed with a key of its own. */
function crx(file: string, zipBytes: Buffer, tamper = false) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const signed = field(1, createHash('sha256').update(der).digest().subarray(0, 16));
  const length = Buffer.alloc(4); length.writeUInt32LE(signed.length);
  const signature = sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), length, signed, zipBytes]), privateKey);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, der), field(2, signature)])), field(10000, signed)]);
  const head = Buffer.alloc(12); head.write('Cr24', 0, 'latin1'); head.writeUInt32LE(3, 4); head.writeUInt32LE(header.length, 8);
  const body = Buffer.from(zipBytes); if (tamper) body[40] ^= 0xff;
  writeFileSync(file, Buffer.concat([head, header, body]));
  return { file, id: extensionId(der), der };
}

const refused = (pattern: RegExp) => (error: unknown) => error instanceof WaymarkError && pattern.test(error.message);
const asPerson = <T>(work: () => T) => runAs(LOCAL_UI_ACTOR, work);

test('#120 a ZIP and a CRX3 install twice with the same id and a valid key in the manifest', t => {
  const { root, store } = lab(t);
  const plain = zip(join(root, 'hello.zip'), { 'manifest.json': JSON.stringify(MANIFEST), 'sw.js': '' });
  const first = asPerson(() => store.install(plain)), second = asPerson(() => store.install(plain));
  assert.equal(first.id, second.id);
  assert.match(first.id, /^[a-p]{32}$/);
  assert.deepEqual([first.keyFrom, second.replaced], ['name', '1.0']);
  const key = Buffer.from(JSON.parse(readFileSync(join(store.dirOf(first.id), 'manifest.json'), 'utf8')).key, 'base64');
  assert.equal(extensionId(key), first.id, 'Chrome takes the id from the key written into the manifest');
  assert.equal(createPublicKey({ key, format: 'der', type: 'spki' }).asymmetricKeyType, 'rsa');
  assert.notEqual(asPerson(() => store.install(plain, { keySeed: 'another' })).id, first.id);

  const localized = zip(join(root, 'loc.zip'), { 'top/manifest.json': JSON.stringify({ ...MANIFEST, name: '__MSG_appName__', default_locale: 'en' }), 'top/_locales/en/messages.json': '{"appName":{"message":"Translator"}}' });
  assert.equal(asPerson(() => store.install(localized)).name, 'Translator');

  const zipBytes = readFileSync(plain);
  const packed = crx(join(root, 'hello.crx'), zipBytes);
  const a = asPerson(() => store.install(packed.file)), b = asPerson(() => store.install(packed.file));
  assert.deepEqual([a.id, b.id, a.keyFrom], [packed.id, packed.id, 'crx']);
  assert.equal(JSON.parse(readFileSync(join(store.dirOf(a.id), 'manifest.json'), 'utf8')).key, packed.der.toString('base64'));
  assert.deepEqual(store.list().map(item => item.id).sort(), [a.id, first.id, store.list().find(item => item.name === 'Translator')!.id, asPerson(() => store.install(plain, { keySeed: 'another' })).id].sort());
});

test('#120 a package that climbs out, links, is too large, is tampered with or has a bad key is refused and leaves nothing', t => {
  const { root, config, store } = lab(t);
  const manifest = JSON.stringify(MANIFEST);
  const climb = zip(join(root, 'climb.zip'), { 'manifest.json': manifest, 'ab/x.js': '' });
  const bytes = readFileSync(climb); bytes.write('..', bytes.indexOf('ab/x.js')); bytes.write('..', bytes.lastIndexOf('ab/x.js')); writeFileSync(climb, bytes);
  assert.throws(() => asPerson(() => store.install(climb)), refused(/outside the folder/));

  const linked = zip(join(root, 'link.zip'), { 'manifest.json': manifest, 'l': '/etc/passwd' });
  const link = readFileSync(linked), central = link.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  link.writeUInt32LE((0o120777 << 16) >>> 0, central + 38); writeFileSync(linked, link);
  assert.throws(() => asPerson(() => store.install(linked)), refused(/is a link/));

  const small = new ExtensionStore(config, { bytes: 2000, entries: 3 });
  const big = zip(join(root, 'big.zip'), { 'manifest.json': manifest, 'a.js': 'x'.repeat(5000) });
  assert.throws(() => asPerson(() => small.install(big)), refused(/unpacks to more than|larger than/));
  const many = zip(join(root, 'many.zip'), { 'manifest.json': manifest, '1': '', '2': '', '3': '' });
  assert.throws(() => asPerson(() => small.install(many)), refused(/entries/));

  const tampered = crx(join(root, 't.crx'), readFileSync(zip(join(root, 'ok.zip'), { 'manifest.json': manifest })), true);
  assert.throws(() => asPerson(() => store.install(tampered.file)), refused(/signature does not match/));
  const badKey = zip(join(root, 'key.zip'), { 'manifest.json': JSON.stringify({ ...MANIFEST, key: 'bm90IGEga2V5' }) });
  assert.throws(() => asPerson(() => store.install(badKey)), refused(/not a public key/));
  assert.throws(() => asPerson(() => store.install(zip(join(root, 'none.zip'), { 'readme.txt': '' }))), refused(/no manifest/));
  assert.throws(() => store.dirOf('../../etc'), refused(/not an extension id/));
  assert.deepEqual(existsSync(store.root) ? readdirSync(store.root) : [], [], 'nothing was left behind');
});

test('#120 agents install, remove and assign extensions only where the person allowed it', t => {
  const { root, config, store } = lab(t);
  const plain = zip(join(root, 'hello.zip'), { 'manifest.json': JSON.stringify(MANIFEST) });
  assert.throws(() => runAs(AGENT as never, () => store.install(plain)), (error: unknown) => error instanceof WaymarkError && error.code === 'ACTION_DENIED');
  const { id } = asPerson(() => store.install(plain));
  assert.throws(() => runAs(AGENT as never, () => checkAssignable(config, [id])), /Only a person/);
  assert.throws(() => asPerson(() => checkAssignable(config, ['abcdefghijklmnopabcdefghijklmnop'])), /not installed/);
  asPerson(() => checkAssignable(config, [id]));
  config.extensions = { agentInstall: true };
  assert.equal(runAs(AGENT as never, () => store.remove(id)), true);
});

/** A stand-in browser that says which one it is, as `--version` does. */
function fakeBrowser(root: string, says: string): string {
  const file = join(root, `browser-${createHash('sha1').update(says).digest('hex').slice(0, 6)}`);
  writeFileSync(file, `#!/bin/sh\necho "${says}"\n`); chmodSync(file, 0o755);
  return file;
}

test('#120 only the profile that lists an extension loads it; Google Chrome 137 and later are given it after the start', { skip: process.platform === 'win32' }, async t => {
  const { root, config, store } = lab(t);
  const { id } = asPerson(() => store.install(zip(join(root, 'hello.zip'), { 'manifest.json': JSON.stringify(MANIFEST) })));
  config.profiles = { work: { extensions: [id] }, home: {} };
  profileSettings(config);
  const chromium = fakeBrowser(root, 'Chromium 158.0.8127.0');
  const work = await extensionLaunch(config, 'work', chromium);
  assert.deepEqual(work.args, [`--disable-extensions-except=${store.dirOf(id)}`, `--load-extension=${store.dirOf(id)}`]);
  assert.deepEqual((await extensionLaunch(config, 'home', chromium)).args, []);
  for (const says of ['Microsoft Edge 141.0.3537.57', 'Google Chrome for Testing 140.0.7339.80', 'Google Chrome 136.0.7103.48']) assert.equal((await extensionLaunch(config, 'work', fakeBrowser(root, says))).args.length, 2, says);
  const branded = await extensionLaunch(config, 'work', fakeBrowser(root, 'Google Chrome 137.0.7151.55'));
  assert.deepEqual([branded.args, branded.loaded, branded.afterStart], [[], [], [store.dirOf(id)]]);
  // Nothing answers on this port: the profile opens without the extension, and that is said.
  const none = await finishExtensionLaunch('work', branded, await freePort());
  assert.deepEqual([none.loaded, none.diagnostic?.reason, none.diagnostic?.extensions], [[], 'branded-chrome', [id]]);
  assert.match(none.diagnostic!.message, /--engine edge/);
  config.profiles = { work: { extensions: [id, 'abcdefghijklmnopabcdefghijklmnop'] } };
  assert.equal((await extensionLaunch(config, 'work', chromium)).diagnostic?.reason, 'missing');
});

const freePort = () => new Promise<number>(resolve => { const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); }); });

const COUNTER = { ...MANIFEST, permissions: ['storage'], background: undefined, content_scripts: [{ matches: ['<all_urls>'], js: ['count.js'] }] };
const COUNT = `chrome.storage.local.get('n', v => { const n = (v.n || 0) + 1; chrome.storage.local.set({ n }, () => { document.documentElement.dataset.ext = chrome.runtime.id + ':' + n; }); });`;

for (const engine of ['chrome', 'edge'] as const) {
  const exe = findEngineExecutable(engine);
  test(`#120 ${engine} runs the extension in the profile it was given and only there, and its data survive a restart`, { skip: !exe && `${engine} is not installed`, timeout: 120_000 }, async t => {
    const made = lab(t), { root, store } = made;
    const base = loadConfig('server', { quiet: true });
    const config = { ...base, settingsFile: made.config.settingsFile } as AppConfig;
    const { id } = asPerson(() => store.install(zip(join(root, 'count.zip'), { 'manifest.json': JSON.stringify(COUNTER), 'count.js': COUNT })));
    config.profiles = { work: { extensions: [id], persona: 'off' }, home: { persona: 'off' } };
    config.browser = { ...config.browser, headless: true };
    config.network = { ...config.network, checkEgress: false };
    const site = createHttpServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<title>page</title>'); });
    await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
    t.after(() => { site.closeAllConnections(); site.close(); });
    const seen = async (profile: string) => {
      const started = await launchStealthChromium({ config, profile, engine, userDir: join(root, `user-${profile}`), managedProxyPort: async () => 0 });
      try {
        const page = await started.context.newPage();
        await page.goto(`http://127.0.0.1:${(site.address() as { port: number }).port}/`);
        return await page.waitForFunction(() => document.documentElement.dataset.ext, undefined, { timeout: profile === 'work' ? 10_000 : 1500 }).then(handle => handle.jsonValue(), () => 'none');
      } finally { await started.close(); }
    };
    assert.equal(await seen('work'), `${id}:1`);
    assert.equal(lastExtensionLaunch(config, 'work')?.diagnostic, undefined);
    assert.equal(await seen('home'), 'none');
    assert.equal(await seen('work'), `${id}:2`, 'what the extension stored is still there');
  });
}
