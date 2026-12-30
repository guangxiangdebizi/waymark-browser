import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { knownValues } from '../src/audit/netlog/analyze.js';
import { piecesOf } from '../src/audit/netlog/decode.js';
import { NetStore, pruneSegments, segmentsOf } from '../src/audit/netlog/NetStore.js';
import { findRow, newerSegments, pick, readBody, readRows } from '../src/audit/netlog/read.js';
import { isSecret, isSignInOrPayment, redactAddress, redactBody, redactHeaders } from '../src/audit/netlog/redact.js';
import type { ExchangeRow } from '../src/audit/netlog/rows.js';
import { typedPasswords } from '../src/browser/login/SavedSignIns.js';
import { netlogSettings } from '../src/core/netlogOptions.js';
import { seenSecrets } from '../src/core/secrets/seenSecrets.js';
import { statePlaces, takeInventory } from '../src/core/state/inventory.js';
import { prepareState } from '../src/core/state/upgrade.js';
import { mcpResult } from '../src/mcp/pipeline.js';
import { removeDir } from './fixtures/removeDir.js';

/** No process has this number. */
const ENDED = 99_999_999;
const folder = (t: TestContext) => { const root = mkdtempSync(join(tmpdir(), 'wm-netstore-')); t.after(() => removeDir(root)); return root; };
const row = (url: string, at = Date.now()): Omit<ExchangeRow, 'id'> => ({ k: 'x', at, profile: 'anon', from: 'page', type: 'Fetch', method: 'GET', url });
const clean = (text: string, type = 'application/json', scope?: 'sent' | 'answer' | 'content') => redactBody(Buffer.from(text), { type }, scope).body.toString();

test('rows and bodies come back, also from a finished segment, and a torn line costs only itself', async t => {
  const root = join(folder(t), 'netlog'), store = new NetStore(root, () => netlogSettings({}));
  const body = await store.body(Buffer.from('{"a":1}'), { text: true }), id = store.append({ ...row('https://a.test/1'), body });
  store.append(row('https://a.test/2'));
  assert.equal(existsSync(root), false, 'written later, off the caller\'s time');
  await store.flush();
  const [segment] = await segmentsOf(root), lines = segment.files.find(file => file.endsWith('.jsonl'))!;
  appendFileSync(lines, '{"k":"x","url":"https://a.test/half');
  assert.deepEqual((await readRows(root)).map(item => (item as ExchangeRow).url).sort(), ['https://a.test/1', 'https://a.test/2']);
  assert.equal((await readBody(root, (await findRow(root, id) as ExchangeRow).body as never))!.toString(), '{"a":1}');
  assert.match(readFileSync(lines, 'utf8').split('\n')[0], /"waymark":"netlog","v":1/);
  assert.equal((await readRows(root, { limit: 1 })).length, 1);
});

test('retention: old days go, then the oldest until all fits; young files stay', async t => {
  const root = join(folder(t), 'netlog'), day = (name: string, kb: number, hoursAgo: number) => {
    mkdirSync(join(root, name), { recursive: true });
    for (const end of ['jsonl', 'pack']) { const file = join(root, name, `100000-${ENDED}-1.${end}`); writeFileSync(file, Buffer.alloc(kb * 512, 65)); const at = Date.now() / 1000 - hoursAgo * 3600; utimesSync(file, at, at); }
  };
  day('20261201', 100, 24 * 20); day('20261220', 600, 30); day('20261221', 600, 20); day('20261222', 600, 0);
  assert.equal(await pruneSegments(root, { retentionDays: 14, maxMb: 1.5 }), 2);
  assert.deepEqual(readdirSync(root).sort(), ['20261221', '20261222']);
  assert.deepEqual(readdirSync(join(root, '20261221')).sort(), [`100000-${ENDED}-1.jsonl.gz`, `100000-${ENDED}-1.pack`], 'lines of a finished segment are packed');
  assert.equal(await pruneSegments(root, { retentionDays: 14, maxMb: 0.0001 }), 1, 'the one still written to stays');
});

test('an engine process that was silent for an hour loses nothing when another one tidies up', async t => {
  const root = join(folder(t), 'netlog'), silent = new NetStore(root, () => netlogSettings({})), other = new NetStore(root, () => netlogSettings({}));
  silent.append(row('https://a.test/before'));
  await silent.flush();
  const [{ files }] = await segmentsOf(root), then = Date.now() / 1000 - 3600;
  for (const file of files) utimesSync(file, then, then);
  other.append(row('https://b.test/'));
  await other.flush();
  silent.append(row('https://a.test/after'));
  await silent.flush();
  assert.deepEqual((await readRows(root)).map(item => (item as ExchangeRow).url).sort(), ['https://a.test/after', 'https://a.test/before', 'https://b.test/']);
});

test('a record of a later form is left alone and named; an upgrade counts the days', async t => {
  const data = folder(t), root = join(data, 'audit', 'netlog');
  mkdirSync(join(root, '20261223'), { recursive: true });
  writeFileSync(join(root, '20261223', '100000-1-1.jsonl'), `{"waymark":"netlog","v":99}\n${JSON.stringify({ ...row('https://later.test/'), id: 'n20261223-100000-1-1-1' })}\n`);
  writeFileSync(join(root, '20261223', '100001-1-2.jsonl.gz'), gzipSync(`{"waymark":"netlog","v":1}\n${JSON.stringify({ ...row('https://now.test/'), id: 'n20261223-100001-1-2-1' })}\n{"k":"x","torn`));
  assert.deepEqual((await readRows(root)).map(item => (item as ExchangeRow).url), ['https://now.test/']);
  assert.ok(newerSegments.has('20261223/100000-1-1'));
  assert.equal((await findRow(root, 'n20261223-100001-1-2-1') as ExchangeRow).url, 'https://now.test/');
  assert.equal(await findRow(root, '../../etc'), undefined);
  assert.equal(await readBody(root, { seg: '../x', at: 0, len: 1, size: 1, text: true }), undefined);
  mkdirSync(join(root, 'exports')); writeFileSync(join(root, 'keep.json'), '{"version":1,"rules":[],"reads":[]}');
  const config = { settingsFile: join(data, 'settings.json'), audit: { directory: join(data, 'audit') }, browser: { userDataDir: join(data, 'profile') } };
  const inventory = takeInventory(statePlaces(config));
  assert.deepEqual(inventory.items.find(item => item.id === 'netlog')!.counts, { networkDays: 1 });
  assert.deepEqual(inventory.unknown, []);
  prepareState(config, { version: '0.33.0' });
  assert.equal((await readRows(root)).length, 1, 'readable after an upgrade');
});

test('names are read as words, and what an answer says is not lost to them', () => {
  for (const name of ['password', 'userPassword', 'new_passwd', 'apiKey', 'x-api-key', 'accessToken', 'session_id', 'card-number', 'clientSecret']) assert.ok(isSecret(name, 'abc'), name);
  for (const [name, value] of [['author', 'Jane Austen'], ['authorId', '1234567890'], ['keyboard', 'us-english'], ['passed', 'yes, all of them'], ['code', 'en-US'], ['countryCode', 'CN'], ['compass', 'north by northwest'], ['tokens', 'x'], ['design', '1234567890123456']]) assert.ok(!isSecret(name, value), name);
  assert.ok(isSecret('code', '482913') && isSecret('otp_code', '1') && !isSecret('code', 'device_not_trusted_by_us', 'answer'));
  assert.equal(clean('{"code":40301,"error":"risk","session_token":"0123456789abcdef"}', undefined, 'answer').replace(/#\w+/, ''), '{"code":40301,"error":"risk","session_token":"***16"}');
  assert.equal(clean('{"xsec_token":"AB0123456789cdef","access_token":"zz9876543210zz","id":7412345678901234567, "n": 1e3}', undefined, 'content').replace(/#\w+/, ''), '{"xsec_token":"AB0123456789cdef","access_token":"***14","id":7412345678901234567, "n": 1e3}');
  assert.equal(clean('{"pin":{"password":1234}, "ok":true}').replace(/#\w+/, ''), '{"pin":{"password":"***4"}, "ok":true}');
});

test('a value used as a secret is masked wherever it turns up again', () => {
  seenSecrets.clear();
  const sid = 'sid-9f8e7d6c5b4a3210', link = 'Zk9Xv2Bn8Rt5Lp1Ws6Yd4Hf0Gc';
  assert.match(redactHeaders({ Cookie: `sid=${sid}; lang=en`, Authorization: 'Bearer tok-abcdef123456', 'Sec-CH-UA': '"Chrome"' }).Cookie, /^sid=\*\*\*20#\w{4}; lang=\*\*\*2#\w{4}$/);
  assert.equal(redactAddress(`https://site.test/magic/${link}?next=%2Fhome&token=abcdefghijklmnop`, { document: true }).replace(/#\w{4}/g, ''), 'https://site.test/magic/***26?next=%2Fhome&token=***16');
  assert.equal(redactAddress('https://site.test/watch/550e8400-e29b-41d4-a716-446655440000/how-to-build-a-house-in-10-days', { document: true }), 'https://site.test/watch/550e8400-e29b-41d4-a716-446655440000/how-to-build-a-house-in-10-days');
  for (const address of ['https://site.test/explore/66f0c5e0000000001e01a2b3', 'https://docs.site.test/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit', 'https://site.test/channel/UC1234567890abcdefghijkl']) {
    assert.equal(redactAddress(address, { document: true, fragment: '#/note/66f0c5e0000000001e01a2b3' }), address, 'the id of a post is not a secret');
    assert.equal(clean('{"id":"66f0c5e0000000001e01a2b3"}'), '{"id":"66f0c5e0000000001e01a2b3"}');
  }
  assert.ok(!redactAddress('https://site.test/a/eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl', { document: true }).includes('eyJ'));
  redactAddress('https://site.test/back', { fragment: '#access_token=frag-1234567890&state=x' });
  assert.ok(!clean('{"x":"frag-1234567890"}').includes('frag'));
  assert.ok(!redactAddress('https://site.test/reset/550e8400-e29b-41d4-a716-446655440000', { document: true }).includes('550e8400'));
  for (const [text, type] of [
    [`{"a":"${sid}","b":["x ${link} y"]}`, 'application/json'], [`a=${encodeURIComponent(sid)}&b=tok-abcdef123456`, 'application/x-www-form-urlencoded'], [`plain ${sid}`, 'text/plain'],
    [`{"d":"${Buffer.from(JSON.stringify({ sid })).toString('base64')}"}`, 'application/json'], [Buffer.from(`xx ${sid} yy`).toString('base64'), 'text/plain'],
    [`--B\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2-long\r\n--B\r\nContent-Disposition: form-data; name="note"\r\n\r\n${sid}\r\n--B--\r\n`, 'multipart/form-data; boundary=B']
  ]) {
    const result = clean(text, type), forms = [sid, link, 'tok-abcdef123456', 'hunter2-long'];
    for (const piece of [result, ...piecesOf(result).map(item => item.text)]) for (const form of forms) assert.ok(!piece.includes(form), `${text} → ${result}`);
  }
  const binary = Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(sid), Buffer.from([0, 9])]), after = redactBody(binary).body;
  assert.deepEqual([after.length, after.includes(sid)], [binary.length, false]);
  assert.equal(redactBody(gzipSync(`{"password":"${sid}"}`)).unpacked, true);
  // A whole body in base64 with a known secret in it, with every length of padding (#313).
  for (const pad of ['', '1', '12']) {
    const wrapped = Buffer.from(JSON.stringify({ t: sid, pad })).toString('base64');
    for (const type of ['text/plain', 'application/x-www-form-urlencoded']) assert.ok(!redactBody(Buffer.from(wrapped), { type }).body.toString().includes(wrapped.slice(0, 24)), `${type} ${wrapped}`);
  }
  seenSecrets.clear();
});

test('a password is known again however a browser writes it into an address, a form or a page', () => {
  const password = 'Sommer!24 (ä) & <b>"o"', form = new URLSearchParams({ x: password }).toString().slice(2), text = password.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const written = { address: encodeURIComponent(password), form, lower: form.replace(/%../g, hex => hex.toLowerCase()), text, attribute: password.replaceAll('&', '&amp;').replaceAll('"', '&quot;'), both: text.replaceAll('"', '&quot;') };
  seenSecrets.clear();
  typedPasswords.clear();
  for (const seen of [seenSecrets, typedPasswords]) seen.note(password);
  for (const [how, form] of Object.entries(written)) {
    assert.ok(!redactAddress(`https://site.test/next?x=${form}`).includes(form), `an address: ${how}`);
    assert.ok(!mcpResult({ html: `<p title="${form}">` }).content[0].text.includes(JSON.stringify(form).slice(1, -1)), `a reply: ${how}`);
  }
  for (const seen of [seenSecrets, typedPasswords]) seen.clear();
});

test('sign-in and payment addresses are known by their words', () => {
  for (const url of ['https://passport.site.test/x', 'https://site.test/api/auth/verify', 'https://site.test/sign-in/state', 'https://pay.site.test/', 'https://site.test/checkout/items', 'nonsense']) assert.ok(isSignInOrPayment(url), url);
  for (const url of ['https://site.test/authors/list', 'https://site.test/payload.json', 'https://www.display.test/feed', 'https://site.test/api/items']) assert.ok(!isSignInOrPayment(url), url);
});

test('a value of this device is found however it was wrapped, and a bare number is not one', () => {
  const known = knownValues({ userAgent: 'Mozilla/5.0 (Test) Chrome/159', gpu: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 5070 (0x00002C02) Direct3D11 vs_5_0 ps_5_0, D3D11)', screen: '2048x1152@1.25', cores: 16, timezone: 'Asia/Shanghai', ip: '203.0.113.9' });
  const seen = (body: Buffer | string) => [...new Set(piecesOf(body).flatMap(piece => known.filter(item => item.is(piece)).map(item => `${item.what}:${piece.path}:${piece.through.join('+')}`)))].sort();
  const inner = JSON.stringify({ s: [2048, 1152], sw: 2048, res: '2048,1152', hw: { concurrency: 16 }, r: 'NVIDIA GeForce RTX 5070', tz: 'Asia/Shanghai', count: 16, id: 203 });
  const expected = (through: string, path = '') => [`cores:${path}hw.concurrency:${through}`, `graphics card:${path}r:${through}`, `screen:${path}res:${through}`, `screen:${path}sw:${through}`, `time zone:${path}tz:${through}`].sort();
  assert.deepEqual(seen(inner), expected(''));
  assert.deepEqual(seen(gzipSync(inner)), expected('gzip'));
  assert.deepEqual(seen(`v=1&d=${encodeURIComponent(gzipSync(inner).toString('base64'))}`), expected('base64+gzip', 'd.'));
  assert.deepEqual(seen(Buffer.from(encodeURIComponent('Mozilla/5.0 (Test) Chrome/159'))), ['userAgent::url']);
  // Padded or not (#313): the equals signs at the end look like a field without a value.
  for (const pad of ['', '1', '12']) {
    const body = JSON.stringify({ tz: 'Asia/Shanghai', pad }), wrapped = Buffer.from(body).toString('base64');
    assert.deepEqual([seen(wrapped), seen(`v=1&d=${wrapped}`), seen(JSON.stringify({ d: wrapped }))], [['time zone:tz:base64'], ['time zone:d.tz:base64'], ['time zone:d.tz:base64']], wrapped);
  }
  assert.deepEqual(piecesOf('refresh_the_whole_list=').map(({ path, through }) => [path, through]), [], 'a field without a value stays one');
  assert.deepEqual(pick({ a: [{ b: 1 }, { b: 2 }] }, 'a[1].b'), 2);
});
