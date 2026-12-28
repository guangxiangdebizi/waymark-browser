import assert from 'node:assert/strict';
import test from 'node:test';
import { withTabs } from '../src/audit/netlog/query.js';
import { readBody, readRows } from '../src/audit/netlog/read.js';
import { hasBody, type ExchangeRow, type NetRow } from '../src/audit/netlog/rows.js';
import { collectorSite, SECRETS } from './fixtures/collectorSite.js';
import { installed, netRuntime, rawRecord, until } from './fixtures/netRuntime.js';

// #196: what the site received is in the record, whoever sent it and even as the page was left; secrets are not.
const MARKERS = ['xhr', 'beacon', 'frame', 'worker', 'shared', 'sw', 'ws'].map(name => `${name}-marker`);

test('every request of a page is recorded, with refused answers and without secrets (#196)', { timeout: 120_000, skip: !installed.length }, async t => {
  const site = await collectorSite();
  t.after(() => site.close());
  const { runtime, log, open } = await netRuntime(t, config => { config.safety = { ...config.safety, mode: 'off' }; });
  const page = await open(`${site.url}/magic/${SECRETS.link}#${SECRETS.link}`);
  await until(() => MARKERS.every(marker => site.seen.some(item => item.path.includes(marker))) && site.seen.some(item => item.path === '/api/verify'));
  const tab = runtime.livePage(page)!;
  await tab.waitForFunction('window.wsAnswered');
  const snapshot = await runtime.snapshot(page) as { refs: Record<string, { ref: string; name: string; role: string }> };
  const field = Object.values(snapshot.refs).filter(item => item.role === 'text' || item.role === 'password');
  await runtime.act({ page, kind: 'fill', fields: [{ ref: field[0].ref, value: 'jane' }, { ref: field[1].ref, value: SECRETS.password }], speed: 'instant' } as never);
  await tab.click('#go');
  await until(() => site.seen.some(item => item.path === '/api/enter'));
  assert.ok(site.seen.find(item => item.path === '/api/enter')!.body.toString().includes('Passw0rd'), 'the site itself gets the password');
  await runtime.tabs('close', page);
  // Leaving is told by the page itself; this Waymark does not wait for it.
  await until(() => site.seen.filter(item => /leave-marker|hidden-marker/.test(item.path)).length === 2);

  const rows = await until(async () => {
    await log.store.flush();
    const all = await readRows(log.root), has = (marker: string) => all.some(row => row.k === 'x' && row.url.includes(marker));
    return [...MARKERS, 'leave-marker', 'hidden-marker', '/api/enter'].every(has) && withTabs(all);
  }).catch(async () => { const all = await readRows(log.root); throw new Error(`missing among ${all.map(row => row.k === 'x' ? row.url : row.k).join('\n')}`); });
  const exchanges = rows.filter((row): row is ExchangeRow => row.k === 'x'), one = (part: string) => exchanges.find(row => row.url.includes(part))!;
  const text = async (body: ExchangeRow['body']) => hasBody(body) ? (await readBody(log.root, body))!.toString('utf8') : '';

  await t.test('each says who sent it, when, and in which tab and visit', () => {
    assert.deepEqual(MARKERS.map(marker => [marker, one(marker).from, one(marker).type]), [
      ['xhr-marker', 'page', 'Fetch'], ['beacon-marker', 'page', 'Ping'], ['frame-marker', 'iframe', 'Fetch'], ['worker-marker', 'worker', 'Fetch'],
      ['shared-marker', 'shared_worker', 'Fetch'], ['sw-marker', 'service_worker', 'Fetch'], ['ws-marker', 'page', 'WebSocket']]);
    const visit = rows.find(row => row.k === 'v')!;
    for (const marker of ['xhr-marker', 'frame-marker', 'worker-marker', 'ws-marker', 'leave-marker']) assert.deepEqual([one(marker).visit, one(marker).tab, one(marker).profile], [visit.id, page, 'anon'], marker);
    assert.ok(visit.k === 'v' && visit.device?.userAgent?.includes('Chrome/') && visit.device.screen);
    assert.match(one('xhr-marker').by!, /\/magic\/\*\*\*.*:\d+$/);
    assert.ok(one('xhr-marker').sent!['User-Agent'] && one('xhr-marker').status === 200 && one('xhr-marker').ip === '127.0.0.1');
    assert.equal(new Set(exchanges.map(row => row.id)).size, exchanges.length);
    assert.equal(exchanges.filter(row => row.url.includes('sw-marker')).length, 1, 'two sessions hold a service worker; it is recorded once');
  });

  await t.test('what was sent and what a refused request said can be read', async () => {
    assert.match(await text(one('xhr-marker').body), /body-marker/);
    assert.match(await text(one('/api/gzip').body), /gzip-marker/, 'what the page compressed is stored unpacked');
    assert.match(await text(one('leave-marker').body), /leave-body/);
    assert.equal(one('leave-marker').leaving, true);
    assert.equal(one('/api/refused').status, 403);
    assert.match(await text(one('/api/refused').answer), /"code":"device_not_trusted"/);
    assert.equal(one('/data/items.json').answer, undefined, 'other answers are kept only when asked for');
    const frame = rows.find((row): row is NetRow & { k: 'f' } => row.k === 'f')!;
    assert.match(await text(frame.body), /ws-frame-marker/);
    assert.equal(frame.of, one('ws-marker').id);
    assert.equal((one('/api/opaque').body as { size: number }).size, 6000);
  });

  await t.test('no secret is in the files, in any form', async () => {
    const raw = rawRecord(log.root);
    assert.ok(raw.includes('body-marker') && raw.includes('gzip-marker'), 'the bodies are in what is searched');
    for (const [name, secret] of Object.entries(SECRETS)) for (const form of [secret, encodeURIComponent(secret), Buffer.from(secret).toString('base64').replace(/=+$/, '')]) assert.ok(!raw.includes(form), `${name}: ${form}`);
    assert.match(one('xhr-marker').sent!.cookie ?? one('xhr-marker').sent!.Cookie, /^sid=\*\*\*\d+#/, 'which cookies went out can be seen');
    assert.match(await text(one('/api/verify').body), /^\{"n":"\*\*\*32#[0-9a-f]{4}"\}$/, 'the token of a one-time link, under a name that says nothing');
    assert.match(await text(one('xhr-marker').body), /author/, 'author is not auth');
    assert.ok((await text(one('xhr-marker').body)).includes('Jane'));
  });
});

test('a request that another interception holds is left to it (#196)', { timeout: 60_000, skip: !installed.length }, async t => {
  const site = await collectorSite();
  t.after(() => site.close());
  const { runtime, open } = await netRuntime(t), page = await open(`${site.url}/quiet`), tab = runtime.livePage(page)!;
  await tab.route('**/data/counts.json', async route => { await new Promise(done => setTimeout(done, 200)); await route.fulfill({ body: 'from the interception' }); });
  assert.equal(await tab.evaluate(async () => (await fetch('/data/counts.json')).text()), 'from the interception');
  assert.ok(!site.seen.some(item => item.path === '/data/counts.json'));
});
