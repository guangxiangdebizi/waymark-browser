import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { collectorSite, SECRETS } from './fixtures/collectorSite.js';
import { installed, netRuntime, rawRecord, until } from './fixtures/netRuntime.js';

// #140: one visit, parsed as often as wanted. #196: queries, the report on a site, HAR.
type Listed = { total: number; refused: number; answersNotKept?: number; visits: Array<{ visit: string; page?: number }>; requests: Array<{ id: string; url: string; status?: number; kept?: number; notKept?: string; leaving?: boolean; visit?: string }> };

for (const engine of installed) test(`the JSON a page loads is kept on request and read later, in ${engine} (#140)`, { timeout: 120_000 }, async t => {
  const site = await collectorSite();
  t.after(() => site.close());
  const { runtime, audit, open, log } = await netRuntime(t, config => { config.browser.engine = engine; });
  const loaded = () => until(() => ['/data/items.json', '/data/detail.json', '/data/counts.json', '/login/state.json', '/api/refused'].every(path => site.seen.some(item => item.path.startsWith(path))));

  const without = await open(site.url);
  await loaded();
  // The server seeing a request is earlier than the recorder getting the answer.
  const before = await until(async () => {
    const found = await runtime.record({ action: 'requests', page: without, url: '/data/' }) as Listed;
    return found.total >= 3 && found;
  });
  assert.deepEqual([before.total, before.requests.filter(row => row.kept).length], [3, 0], 'nothing is kept that nobody asked for');

  await assert.rejects(runtime.record({ action: 'keep', profile: 'person', url: site.host }), /may be signed in.*Nothing was changed/s);
  assert.deepEqual(log.rules.all(), []);
  const kept = await runtime.record({ action: 'keep', profile: 'anon', url: site.host }) as { keeping: Array<{ hosts: string[]; types: string[] }> };
  assert.deepEqual(kept.keeping.map(({ hosts, types }) => [hosts, types]), [[['127.0.0.1'], ['json']]]);

  site.seen.length = 0;
  const page = await open(site.url);
  await loaded();
  const list = await until(async () => { const found = await runtime.record({ action: 'requests', page, url: '.json' }) as Listed; return found.total >= 4 && found.requests.every(item => item.kept !== undefined || item.notKept) && found; });
  assert.equal(list.total, 4);
  const row = (part: string) => list.requests.find(item => item.url.includes(part))!;
  assert.ok(row('items').kept && row('detail').kept && row('counts').kept);
  assert.equal(row('/login/').notKept, 'sign_in_address', 'an address of a sign-in is never kept');
  assert.equal(list.answersNotKept, 1, 'what was left out is counted');
  assert.equal(site.seen.filter(item => item.path.startsWith('/data/')).length, 3, 'the site got no further request');

  const at = async (part: string, path: string) => (await runtime.record({ action: 'request', id: row(part).id, path }) as { answer: { value: unknown; error?: string } }).answer;
  assert.deepEqual((await at('items', 'items.*.title')).value, ['first item', 'second item']);
  assert.equal((await at('counts', 'views')).value, 99);
  assert.match((await at('counts', 'nothing.here')).error!, /nothing at/);
  const whole = await runtime.record({ action: 'request', id: row('items').id }) as { answer: { text: string } };
  assert.ok(whole.answer.text.includes('"big":7412345678901234567'), 'a long number is not rounded');
  assert.ok(whole.answer.text.includes('content-token'), 'a token that names content stays in what is kept');
  assert.ok(!rawRecord(log.root).includes(SECRETS.cookie), 'a cookie in an answer does not');

  await runtime.tabs('close', page);
  const ledger = await until(() => audit.list(50, event => event.action === 'network.kept')[0]);
  const all = await runtime.record({ action: 'requests', profile: 'anon', limit: 500 }) as Listed;
  const { answers, notKept, visit } = ledger.detail as { answers: number; notKept: number; visit: string };
  assert.equal(visit, row('items').visit);
  assert.deepEqual([answers, notKept, ledger.profile], [all.requests.filter(item => item.kept !== undefined && item.status! < 400 && item.visit === visit).length, 1, 'anon']);
  assert.ok(!JSON.stringify(ledger).includes('first item'), 'the ledger has numbers, not content');

  const ended = await runtime.record({ action: 'keep', profile: 'anon', days: 0 }) as { ended: number; keeping: unknown[] };
  assert.deepEqual([ended.ended, ended.keeping], [1, []]);
});

test('queries: what an action set off, the report on a site, a HAR file, and leaving a page in every way (#196)', { timeout: 120_000, skip: !installed.length }, async t => {
  const site = await collectorSite();
  t.after(() => site.close());
  const { runtime, open } = await netRuntime(t);
  // On the way to another address the last beacons are caught while reads are recorded.
  await runtime.record({ action: 'keep', profile: 'anon', reads: true });
  const page = await open(site.url), tab = runtime.livePage(page)!;
  await until(() => site.seen.some(item => item.path.includes('frame-marker')) && site.seen.some(item => item.path === '/api/gzip'));

  // The page says goodbye on a new address, a reload and a link of its own.
  const left = async (go: () => Promise<unknown>) => {
    const count = site.seen.filter(item => /leave-marker|hidden-marker/.test(item.path)).length;
    await go();
    await until(() => site.seen.filter(item => /leave-marker|hidden-marker/.test(item.path)).length === count + 2);
  };
  await left(() => runtime.navigateAction(page, 'reload'));
  await left(() => runtime.navigateAction(page, 'url', `${site.url}/open/2`));
  await left(() => tab.evaluate(() => { location.href = '/open/3'; }).then(() => tab.waitForURL('**/open/3')));
  const goodbyes = await until(async () => { const found = await runtime.record({ action: 'requests', page, url: '-marker' }) as Listed; const rows = found.requests.filter(row => row.leaving); return rows.length >= 6 && { rows, visits: found.visits }; });
  assert.equal(goodbyes.rows.length, 6);
  const later = goodbyes.visits[0].visit;
  assert.ok(goodbyes.rows.every(row => row.visit && row.visit !== later), 'each belongs to the page that sent it, not to the one that came');

  const act = await runtime.act({ page, kind: 'click', ref: Object.values((await runtime.snapshot(page) as any).refs as Record<string, { ref: string; role: string }>).find(item => item.role === 'button')!.ref } as never) as { traceId: string };
  const off = await until(async () => { const found = await runtime.record({ action: 'requests', id: act.traceId }) as Listed; return found.total > 0 && found; });
  assert.deepEqual(off.requests.map(row => new URL(row.url).pathname), ['/api/enter'], 'what this click set off');
  await assert.rejects(runtime.record({ action: 'requests', id: 'nope' }), /no action/);

  const report = await runtime.record({ action: 'site', url: '127.0.0.1' }) as Awaited<ReturnType<typeof import('../src/audit/netlog/analyze.js').siteReport>>;
  const shown = (to: string) => report.shown.filter(item => item.to.endsWith(to)).map(({ what, in: where, through }) => [what, where, ...(through ?? [])].join(' | ')).sort();
  assert.deepEqual(shown('/api/collect'), ['screen | body screen', 'userAgent | body ua']);
  assert.ok(shown('/api/packed').includes('userAgent | body ua | base64') && shown('/api/packed').some(item => item.startsWith('time zone | body tz | base64')), shown('/api/packed').join('\n'));
  assert.deepEqual(shown('/api/gzip'), ['userAgent | body ua'], 'the record holds it unpacked');
  assert.equal(report.receivers.find(item => item.to.endsWith('/api/opaque'))!.form, 'unreadable');
  assert.match(report.notes[0], /cannot be read/);
  assert.deepEqual(report.refused.map(({ to, status }) => [to.split('/').slice(1).join('/'), status]), [['api/refused', 403]]);
  assert.match(report.refused[0].answer!, /device_not_trusted/);

  const har = await runtime.record({ action: 'har', page }) as { file: string; requests: number };
  assert.ok(existsSync(har.file));
  const file = JSON.parse(readFileSync(har.file, 'utf8')) as { log: { version: string; pages: unknown[]; entries: Array<{ request: { url: string; headers: unknown[] }; response: { status: number; content: { text?: string } } }> } };
  assert.deepEqual([file.log.version, file.log.pages.length, file.log.entries.length], ['1.2', 4, har.requests]);
  assert.match(file.log.entries.find(entry => entry.request.url.endsWith('/api/refused'))!.response.content.text!, /device_not_trusted/);
  for (const secret of Object.values(SECRETS)) assert.ok(!readFileSync(har.file, 'utf8').includes(secret));
});
