import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { EgressNavigation } from '../src/browser/network/egressNavigation.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import type { AppConfig } from '../src/types.js';
import { clash, poolLab, waitFor, type PoolLab } from './fixtures/poolLab.js';
import { removeDir } from './fixtures/removeDir.js';

// Who gets a node, who waits for whom, and what goes out for whom (#321, #322, #323, #325, #330). Accounts leave through the
// person's own nodes and wait for nothing else; lists for everybody are read and checked behind them, and only as long
// as somebody has a use for them.

const OWN = 'https://provider.example/sub?token=t1', LIST = 'https://nodes.example/list.yaml', GONE = 'https://gone.example/list.yaml';
const both = { subscriptions: [OWN], publicLists: [{ url: LIST }] };
const web = (): NonNullable<PoolLab['web']> => ({ [OWN]: clash('Paid|paid.example'), [LIST]: clash('Free|free.example') });

test('#321 a profile that keeps sign-ins from now on leaves a public node at once and gets one of the person\'s own', async () => {
  const keeps = new Set<string>(), delays: Record<string, number | undefined> = { Paid: 300 }, lab = { web: web(), delays: (name: string) => name === 'Paid' ? delays.Paid : 20, anonymous: (profile: string) => !keeps.has(profile), times: { healthMs: 30 } };
  const s = await poolLab(both, [['p', 'auto']], lab);
  const kept: Array<[string, { id: string; shared?: boolean }]> = [];
  try {
    await s.pool.endpoint('p');
    assert.match(s.at('p'), /^Free #/);
    s.told.length = 0;
    keeps.add('p');
    // Every change of a profile's settings tells the pool its route, also when that is the same.
    s.pool.setRoute('p', 'auto');
    await waitFor(() => s.at('p') === 'Paid', 'its own node');
    assert.deepEqual(s.told.filter(({ profile }) => profile === 'p').map(({ node }) => node), ['REJECT', 'Paid'], 'closed first');

    // And a page that opens before anybody has told the pool.
    keeps.clear();
    await s.pool.move('p', () => 0);
    assert.match(s.at('p'), /^Free #/);
    delays.Paid = undefined;
    keeps.add('p');
    await s.pool.endpoint('p');
    assert.equal(s.at('p'), 'REJECT', 'no node of the person\'s own answers, so there is none');
    await sleep(200);
    assert.equal(s.at('p'), 'REJECT', 'and stays without');
    delays.Paid = 40;
    await waitFor(() => s.at('p') === 'Paid', 'it has one again by itself');
    keeps.clear();
    for (const selector of ['public', 'auto']) {
      s.pool.setRoute('p', selector);
      await s.pool.endpoint('p');
      assert.match(s.at('p'), /^Free #/);
      kept.push([selector, JSON.parse(await readFile(join(s.dir, 'assignments.json'), 'utf8')).p]);
    }
  } finally { await s.done(true); }

  // The next run finds a public node beside a name that keeps sign-ins by now, with its mark or without one.
  keeps.add('p');
  try {
    for (const [selector, pin] of kept) for (const written of [pin, { ...pin, shared: undefined }]) {
      assert.equal(pin.shared, true);
      await writeFile(join(s.dir, 'assignments.json'), JSON.stringify({ p: written }));
      const later = await poolLab(both, [['p', selector]], { ...lab, dir: s.dir });
      try {
        await later.pool.endpoint('p');
        assert.equal(later.at('p'), selector === 'auto' ? 'Paid' : 'REJECT', 'the old choice counts for nothing');
        assert.ok(!later.told.some(({ profile, node }) => profile === 'p' && node.startsWith('Free')), 'not for a moment');
      } finally { await later.done(true); }
    }
  } finally { await removeDir(s.dir); }
});

test('#325 dead nodes of strangers hold up no account, and whoever has no use for them no longer than its own choice', async () => {
  const dead = Array.from({ length: 120 }, (_, i) => `JP ${i}|jp${i}.example`), alive = Array.from({ length: 8 }, (_, i) => `US ${i}|us${i}.example`);
  const s = await poolLab(both, [['account', 'auto'], ['anon-1', 'region:JP'], ['anon-2', 'region:US']], {
    web: { [OWN]: clash('Paid|paid.example'), [LIST]: clash(...dead, ...alive) }, delays: name => name.startsWith('JP') ? undefined : 20, takes: name => name.startsWith('JP') ? 300 : 5
  });
  const timed = async (profile: string) => { const started = Date.now(); await s.pool.endpoint(profile); return Date.now() - started; };
  try {
    const [account, first, second] = await Promise.all(['account', 'anon-1', 'anon-2'].map(timed));
    // Ten times twelve dead nodes take three seconds, on a quick computer as on a busy one.
    assert.ok(account < first / 2, `the account waited ${account} ms of ${first}`);
    assert.ok(second < first / 2, `${second} ms for a region that answers, ${first} ms for one that does not`);
    assert.deepEqual([s.at('account'), s.at('anon-1'), s.at('anon-2').slice(0, 2)], ['Paid', 'REJECT', 'US']);
    await s.settled();
    const started = Date.now();
    await s.pool.start();
    assert.ok(Date.now() - started < first / 2, 'nor does the next round wait');
    assert.equal(new Set(s.checked).size, 129);
    assert.ok(s.checked.length < 129 * 3, `129 nodes were asked ${s.checked.length} times`);
  } finally { await s.done(); }
});

test('#325 an account does not wait for lists that are slow to come; who keeps no sign-ins does, for the first of them', async () => {
  const s = await poolLab(both, [['account', 'auto'], ['anon-1', 'auto']], { web: web(), slow: url => url === LIST ? 1500 : 0 });
  try {
    const started = Date.now(), took = (work: Promise<unknown>) => work.then(() => Date.now() - started);
    const [account, visitor] = await Promise.all([took(s.pool.endpoint('account')), took(s.pool.endpoint('anon-1'))]);
    assert.ok(account < 1200 && visitor >= 1490, `${account} and ${visitor} ms`);
    assert.deepEqual([s.at('account'), s.at('anon-1').slice(0, 6)], ['Paid', 'Paid', 'Free #'].slice(1));
  } finally { await s.done(); }
});

test('#322 a source that cannot be read is tried again later and later, and has no say in when the others are read', async () => {
  const settings = { subscriptions: [OWN], publicLists: [{ url: LIST }, { url: GONE }] }, served = web();
  const s = await poolLab(settings, [['account', 'auto']], { web: served, times: { healthMs: 10, retryMs: 50 } });
  const times = (url: string) => s.asked.filter(item => item.url === url).length;
  try {
    await s.pool.endpoint('account');
    await sleep(1000);
    // At 0, 50, 150, 350 and 750 ms, where every round asked before.
    assert.deepEqual([times(OWN), times(LIST)], [1, 1]);
    assert.ok(times(GONE) >= 3 && times(GONE) <= 5, `${times(GONE)} times in a second`);
    const before = times(GONE);
    await s.set(settings);
    assert.deepEqual([times(OWN), times(LIST), times(GONE) - before], [2, 2, 1], 'somebody asks, and all of them are read');
    served[GONE] = clash('Back|back.example');
    await waitFor(() => s.pool.nodes().length === 3, 'it is back');
    const then = times(GONE);
    await sleep(300);
    assert.deepEqual([times(OWN), times(LIST), times(GONE)], [2, 2, then], 'and has its hour like the others');
  } finally { await s.done(); }
});

test('#323 where no service is to be asked where the profiles leave, none is asked about the nodes either', async () => {
  for (const checkEgress of [false, true]) {
    let asked = 0;
    const s = await poolLab({ ...both, checkEgress }, [['account', 'auto']], { web: web(), leaves: () => { asked++; return { ip: '198.51.100.1', country: 'US' }; } });
    try { await s.pool.endpoint('account'); await s.settled(); assert.equal(asked > 0, checkEgress); } finally { await s.done(); }
  }
});

test('#322 what is kept in memory is of the lists of today', async () => {
  const page = 'https://nodes.example/feed', file = (day: number) => `https://files.nodes.example/${day}.yaml`, served = web();
  const s = await poolLab({ publicLists: [{ url: page }] }, [['anon-1', 'auto']], { web: served });
  const inside = s.pool as unknown as { feeds: { copies: Map<string, ReadonlyMap<string, unknown>> }; health: { delays: Map<string, unknown> }; turns: { past: Map<string, unknown> } };
  const held = () => [...inside.feeds.copies.values()].flatMap(copies => [...copies.keys()]);
  try {
    for (let day = 1; day < 8; day++) {
      served[page] = `<rss>${[day, day - 1].map(n => `<item><link>${file(n)}</link></item>`).join('')}</rss>`;
      served[file(day)] = clash(...['a', 'b', 'c'].map(name => `${name}${day}|${name}${day}.example`));
      await s.set({ publicLists: [{ url: page }] });
      await s.settled();
    }
    assert.deepEqual(held().sort(), [file(6), file(7), page].sort());
    assert.deepEqual([inside.health.delays.size, s.pool.nodes().length, inside.turns.past.size], [6, 6, 1]);
    // What was read to see whether it is a list, and was not taken.
    await s.pool.readPublic({ url: LIST });
    await s.pool.start();
    assert.ok(!held().includes(LIST));
    // A file that cannot be read for an hour keeps its nodes; one that the page no longer names is gone.
    served[file(7)] = undefined;
    await s.set({ publicLists: [{ url: page }] });
    assert.equal(s.pool.nodes().length, 6);
  } finally { await s.done(); }
});

test('#330 a visitor at rest gives its node back; it keeps its port and is as new when it comes again', async () => {
  const served = { [OWN]: clash('A|a.example') }, s = await poolLab({ subscriptions: [OWN] }, [['anon-1', 'auto']], { web: served });
  try {
    const port = await s.pool.endpoint('anon-1');
    assert.equal(s.at('anon-1'), 'A');
    await s.pool.rest('anon-1');
    assert.deepEqual([s.at('anon-1'), s.pool.selected('anon-1'), s.pool.routeOf('anon-1'), s.pool.serves('anon-1'), s.pool.rests('anon-1'), s.pool.nodes()[0].usedBy], ['REJECT', 'REJECT', 'auto', false, true, []]);
    // A run that takes it and gives it up in the same moment.
    await Promise.all([s.pool.endpoint('anon-1'), s.pool.rest('anon-1')]);
    assert.deepEqual([s.at('anon-1'), s.pool.rests('anon-1')], ['REJECT', true], 'what was said last holds');
    s.pool.setRoute('account', 'auto');
    await s.pool.endpoint('account');
    assert.equal(s.at('account'), 'A', 'the only node is free for whoever needs one');
    await s.settled();
    s.checked.length = 0;
    await s.pool.start();
    assert.deepEqual(s.checked, ['A'], 'and is checked for the account alone');
    await s.pool.rest('account');
    assert.deepEqual([s.at('account'), s.pool.rests('account')], ['A', false], 'an account never rests');

    served[OWN] = clash('A|a.example', 'B|b.example');
    await s.set({ subscriptions: [OWN] });
    await s.settled();
    assert.deepEqual([s.at('anon-1'), s.at('account')], ['', 'A'], 'also with other nodes and another config');
    assert.equal(await s.pool.move('anon-1', () => 0), undefined);
    assert.equal(await s.pool.endpoint('anon-1'), port);
    assert.equal(s.at('anon-1'), 'B');
    await Promise.all([s.pool.rest('anon-1'), s.pool.endpoint('anon-1')]);
    assert.deepEqual([s.at('anon-1'), s.pool.rests('anon-1')], ['B', false], 'and the other way round it goes on');

    const moving = s.pool.move('anon-1', () => 0);
    await s.pool.rest('anon-1');
    await moving;
    assert.ok(['', 'REJECT'].includes(s.at('anon-1')) && s.pool.rests('anon-1'), 'whatever is under way for it');
    s.pool.setRoute('anon-1', 'B');
    await s.pool.start();
    await s.seated();
    assert.equal(s.at('anon-1'), 'B', 'another choice is one for a profile that is awake');
  } finally { await s.done(); }
});

test('#330 a visitor can rest before the pool runs, and still does after a restart; the accounts have the nodes they had', async () => {
  const served = { [OWN]: clash('A|a.example', 'B|b.example', 'C|c.example') }, routes: Array<[string, string]> = [['anon-1', 'auto'], ['account', 'B']];
  const first = await poolLab({ subscriptions: [OWN] }, routes, { web: served });
  await Promise.all([first.pool.endpoint('account'), first.pool.endpoint('anon-1')]);
  assert.deepEqual([first.at('account'), first.at('anon-1')], ['B', 'A']);
  await first.done(true);
  const second = await poolLab({ subscriptions: [OWN] }, routes, { web: served, dir: first.dir });
  await second.pool.rest('anon-1');
  assert.deepEqual([second.pool.status().state, second.pool.selected('anon-1')], ['idle', 'REJECT']);
  await second.pool.endpoint('account');
  await second.settled();
  assert.deepEqual([second.at('account'), second.at('anon-1')], ['B', '']);
  await second.done(true);
  const third = await poolLab({ subscriptions: [OWN] }, routes, { web: served, dir: first.dir });
  try {
    await third.pool.endpoint('account');
    await third.settled();
    assert.deepEqual([third.at('account'), third.at('anon-1'), third.pool.rests('anon-1')], ['B', '', true]);
    await third.pool.endpoint('anon-1');
    assert.equal(third.at('anon-1'), 'A');
  } finally { await third.done(true); }
  // That run ended while the visitor was at work, so nobody gave its node back.
  const fourth = await poolLab({ subscriptions: [OWN] }, routes, { web: served, dir: first.dir, idle: ['anon-1', 'account'] });
  try {
    assert.deepEqual([fourth.pool.selected('anon-1'), fourth.pool.rests('account')], ['REJECT', false]);
    await fourth.pool.endpoint('account');
    await fourth.settled();
    assert.deepEqual([fourth.at('account'), fourth.at('anon-1')], ['B', ''], 'whoever makes the pool says who has nothing to do');
    await fourth.pool.endpoint('anon-1');
    assert.equal(fourth.at('anon-1'), 'A');
  } finally { await fourth.done(); }
});

test('#330 whoever only looks wakes no visitor at rest: not the listing, and not the probe of a node that it was on', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wm-rest-')), asked: string[] = [], nodeOf = (profile: string) => profile === 'account' ? 'node-1' : 'REJECT';
  t.after(() => removeDir(root));
  const config = { browser: { userDataDir: root }, network: { checkEgress: true, checkDns: false }, profiles: { 'anon-1': { proxy: 'pool:auto' }, account: { proxy: 'pool:auto' } } } as unknown as AppConfig;
  const report = new ProfileReport(config, { counts: async () => new Map(), route: nodeOf, sessionFetch: () => undefined, openContext: () => undefined, idleEcho: async profile => { asked.push(profile); return undefined; } });
  // Their settings were changed, so the listing asks through the port of a profile that does not run (#79).
  for (const profile of ['anon-1', 'account']) report.invalidate(profile);
  await report.list();
  assert.deepEqual(asked, ['account']);
  const nav = new EgressNavigation({ config, poolNode: nodeOf, poolEndpoint: async profile => { asked.push(profile); return 1; } }, { lastRequestedUrl: new Map(), lastNavStatus: new Map(), lastNavFailure: new Map() });
  t.after(() => nav.close());
  const probe = (...profiles: string[]) => (nav as unknown as { probeTargets(egress: object): Promise<unknown[] | undefined> }).probeTargets({ key: 'pool:node-1', server: { kind: 'pool', selector: 'auto' }, profiles, sites: ['https://shop.example/'] });
  assert.deepEqual([(await probe('anon-1', 'account'))?.length, await probe('anon-1'), asked], [1, undefined, ['account', 'account']]);
});

test('#330 with a list hung in and nobody awake nothing goes out; the next one has it read, and gets a node that answers now', async () => {
  const served = web(), dead = new Set<string>();
  const s = await poolLab({ publicLists: [{ url: LIST }] }, [['anon-1', 'public']], { web: served, delays: name => dead.has(name.split(' ')[0]) ? undefined : 20, leaves: () => ({ ip: '198.51.100.1', country: 'US' }), times: { refreshMs: 60, healthMs: 10 } });
  const quiet = async () => { await sleep(60); const before = [s.asked.length, s.checked.length, s.loads()]; await sleep(500); return [s.asked.length, s.checked.length, s.loads()].map((count, i) => count - before[i]); };
  try {
    await s.pool.endpoint('anon-1');
    await waitFor(() => s.asked.length > 2, 'as long as it is awake the list is read each interval');
    await s.pool.rest('anon-1');
    assert.deepEqual(await quiet(), [0, 0, 0], 'eight intervals');
    assert.equal(s.starts(), 1, 'the core runs on');
    served[LIST] = clash('New|new.example');
    dead.add('Free');
    const { length } = s.asked, since = Date.now();
    await s.pool.endpoint('anon-1');
    assert.match(s.at('anon-1'), /^New #/, 'the one of before does not answer any more');
    await s.pool.rest('anon-1');
    const readings = s.asked.length - length;
    assert.ok(readings >= 1 && readings <= 1 + (Date.now() - since) / 60, `read once, and again only when that took an interval: ${readings}`);
    assert.deepEqual(await quiet(), [0, 0, 0]);

    // A profile that is given the pool is somebody, before its first page.
    s.pool.setRoute('anon-2', 'public');
    await waitFor(() => /^New #/.test(s.at('anon-2')), 'a node for it');
    await s.pool.rest('anon-2');
    assert.deepEqual(await quiet(), [0, 0, 0]);

    // Somebody opens the page of the pool and has its nodes tested: that is somebody.
    s.checked.length = 0;
    await s.pool.test();
    assert.deepEqual([...new Set(s.checked.map(name => name.slice(0, 3)))], ['New']);
  } finally { await s.done(); }

  // An account keeps the pool awake, whether its browser runs or not.
  const other = await poolLab(both, [['account', 'auto'], ['anon-1', 'public']], { web: web(), times: { refreshMs: 60, healthMs: 10 } });
  try {
    await Promise.all([other.pool.endpoint('account'), other.pool.endpoint('anon-1')]);
    await other.pool.rest('anon-1');
    const { length } = other.asked;
    await waitFor(() => other.asked.length > length + 2, 'its lists are read');
  } finally { await other.done(); }
});
