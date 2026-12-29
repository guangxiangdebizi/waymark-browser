import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ExternalEnginePool } from '../src/browser/engine/ExternalEngines.js';
import { ExitBook, openExits } from '../src/browser/network/exits.js';
import { networkAction } from '../src/browser/network/poolActions.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { sharedExits } from '../src/browser/network/sharedExits.js';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { withAccess } from '../src/core/auth/access.js';
import type { Principal } from '../src/core/auth/policy.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { WaymarkError } from '../src/errors.js';
import { AdaptiveSessionCadence } from '../src/capabilities/providers/SessionCadence.js';
import { ScheduleStore } from '../src/schedules/store.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #137, phase 0: profiles behind one exit are shown as a group, share its limits, and a new one is not added by accident.

const HOME = '198.51.100.7', ABROAD = '203.0.113.9';
const port = (n: number) => `http://127.0.0.1:${n}`;
const geo = (international: string | null, domestic: string | null = null) => ({ domestic: domestic === null ? null : { ip: domestic }, international: international === null ? null : { ip: international } }) as never;
const names = (error: unknown) => (error as WaymarkError).data.profiles;

interface Rig { profiles?: Record<string, object>; network?: object; proxy?: object; leavesFrom?: Record<string, string>; pool?: object }
/** The real change of a profile, on a settings file of its own. `leavesFrom` answers for the echo services, by proxy port. */
function rig(t: TestContext, { profiles = {}, network, proxy, leavesFrom = {}, pool }: Rig = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wm-137-')), settingsFile = join(root, 'settings.json');
  t.after(() => removeDir(root));
  writeFileSync(settingsFile, JSON.stringify({ profiles, ...(proxy ? { proxy } : {}) }));
  const closed: string[] = [], asked: string[] = [];
  const config = { profiles: structuredClone(profiles), settingsFile, ...(proxy ? { proxy } : {}), network: networkSettings(network), browser: { userDataDir: root }, storage: { dataDir: root } } as unknown as AppConfig;
  const s = {
    config, assertNotPaused() {}, updatingProfiles: new Set(), openingProfiles: new Map(), profileContexts: new Map(), pages: new Map(), pool,
    externalEngines: {
      closeProfile: async (name: string) => { closed.push(name); },
      pathOver: async (server: { port: number }) => {
        asked.push(String(server.port));
        const ip = leavesFrom[server.port];
        return { read: async (url: string) => { if (!ip) throw new Error('no answer'); return url.includes('ipip') ? `当前 IP：${ip}  来自于：中国` : JSON.stringify({ ip, country: 'US' }); } };
      }
    }
  } as unknown as RuntimeState;
  const book = openExits(config, profile => (pool as { selected?(name: string): string | undefined } | undefined)?.selected?.(profile));
  return { s, config, book, closed, asked, saved: () => JSON.parse(readFileSync(settingsFile, 'utf8')).profiles as Record<string, { proxy?: string }>, give: (name: string, to: string) => updateProfile(s, name, { proxy: to }) };
}

test('#137: two proxy ports with one address behind them are one group in the listing and for the console', async t => {
  const { s, config, book } = rig(t, { network: { checkEgress: false }, profiles: { a: { proxy: port(7001) }, b: { proxy: port(7002) }, c: { proxy: port(7003) } } });
  assert.equal(sharedExits(config, book).size, 0, 'nothing is known of three ports');
  book.note('a', geo(ABROAD)); book.note('b', geo(ABROAD)); book.note('c', geo('203.0.113.10'));
  const shared = sharedExits(config, book);
  assert.deepEqual([...shared.keys()].sort(), ['a', 'b']);
  assert.deepEqual(shared.get('a')!.with, ['b']);
  assert.equal(shared.get('a')!.id, shared.get('b')!.id);
  assert.equal(shared.get('a')!.measured, true);
  assert.ok(!JSON.stringify([...shared]).includes(ABROAD), 'the group is named without the address');

  const report = new ProfileReport(config, { counts: async () => new Map(), route: () => undefined, sessionFetch: () => undefined, openContext: () => undefined } as never);
  const listed = await report.list();
  assert.deepEqual(listed.filter(item => item.sharedExit).map(item => [item.name, item.sharedExit!.with]), [['a', ['b']], ['b', ['a']]]);

  (s as { pool: unknown }).pool = { nodes: () => [], status: () => ({ state: 'idle' }), rests: () => false, adapters: async () => ({ interfaces: [] }), usage: { today: () => [], date: () => '2026-12-27' } };
  const { profiles } = await networkAction(s, { action: 'status' }) as { profiles: Array<{ profile: string; sharedExit?: { with: string[]; overLimit?: boolean } }> };
  assert.deepEqual(profiles.filter(item => item.sharedExit).map(item => [item.profile, item.sharedExit!.with, item.sharedExit!.overLimit]), [['a', ['b'], true], ['b', ['a'], true]]);
});

test('#137: a challenge met by one profile pauses that site for every profile behind the exit, and only there', () => {
  const book = new ExitBook({ profiles: { a: { proxy: port(7001) }, b: { proxy: port(7002) }, c: { proxy: port(7003) } } });
  book.note('a', geo(ABROAD)); book.note('b', geo(ABROAD)); book.note('c', geo(HOME));
  const store = new ScheduleStore(':memory:', visit => book.keyOf(visit.profile ?? 'default', visit.url)), now = Date.parse('2026-12-20T00:00:00Z');
  store.visits.exits = book;
  const at = (profile: string, url = 'https://shop.example/list') => store.placeOf({ url, profile });
  store.visits.refused(at('a'), { reason: 'challenge', profile: 'a' }, now);
  assert.ok(store.visits.restOf(at('b'), now + 60_000), 'b leaves where a met it');
  assert.equal(store.visits.restOf(at('b', 'https://other.example/'), now + 60_000), undefined);
  assert.equal(store.visits.restOf(at('c'), now + 60_000), undefined);
  store.close();

  const cadence = new AdaptiveSessionCadence({}, () => 0.5), place = (profile: string) => ({ profile, site: 'shop.example', exit: book.idOf(book.keyOf(profile, 'https://shop.example/')) });
  const speed = (profile: string) => cadence.planCadence({ ...place(profile), textLength: 100, outcome: 'content' }).speedFactor;
  cadence.recordOutcome({ ...place('a'), outcome: 'challenge' });
  assert.ok(speed('b') < 1, 'an agent in b slows down as well');
  assert.equal(speed('c'), 1);
});

test('#137: a second profile is not given an exit that has one: a typed error names the group and nothing changes', async t => {
  const { s, give, saved, closed } = rig(t, { profiles: { first: { proxy: port(7001) }, second: { label: 'Second' } } });
  await assert.rejects(give('second', port(7001)), (error: unknown) => {
    assert.ok(error instanceof WaymarkError);
    assert.equal(error.code, 'EXIT_IN_USE');
    assert.deepEqual([error.data.profiles, error.data.limit, error.data.reason], [['first'], 1, 'exit-in-use']);
    assert.match(error.message, /Profile second was not changed/);
    assert.match(error.message, /network\.maxProfilesPerExit to 2 in the settings file and restart/);
    return true;
  });
  assert.equal(saved().second.proxy, undefined);
  assert.equal(s.config.profiles!.second.proxy, undefined);
  assert.deepEqual(closed, []);
  assert.equal(s.updatingProfiles.size, 0);
  await assert.rejects(give('brand-new', port(7001)), { code: 'EXIT_IN_USE' });
  assert.equal(saved()['brand-new'], undefined);
  // It is free for the next one when it is given up.
  await give('first', 'direct');
  await give('second', port(7001));
  assert.equal(saved().second.proxy, port(7001));
});

test('#137: another port is asked for its address before it is given to a profile', async t => {
  const { book, give, asked, saved } = rig(t, { leavesFrom: { 7001: ABROAD, 7002: ABROAD, 7003: '203.0.113.77' } });
  await give('first', port(7001));
  assert.deepEqual(asked, [], 'the first profile with a route shares with nobody, so nobody is asked');
  book.note('first', geo(ABROAD, ABROAD));
  await assert.rejects(give('second', port(7002)), error => { assert.deepEqual(names(error), ['first']); return (error as WaymarkError).code === 'EXIT_IN_USE'; });
  await give('second', port(7003));
  await give('third', port(7009));
  assert.equal(saved().third.proxy, port(7009), 'a proxy that does not answer now is not refused');
  assert.deepEqual(asked, ['7002', '7003', '7009']);
});

test('accounts with logins of their own at one gateway share an exit only where both were seen at one address', t => {
  const gateway = (login: string) => ({ proxy: `http://${login}@127.0.0.1:7001` }), url = 'https://shop.example/list';
  const { config, book } = rig(t, { profiles: { a: gateway('user-1:pw'), b: gateway('user-2:pw'), c: gateway('user:pw-3'), twin: gateway('user-2:pw') } });
  const shared = () => Object.fromEntries([...sharedExits(config, book)].map(([name, exit]) => [name, exit.with])), exits = () => new Set(['a', 'b', 'c', 'twin'].map(name => book.idOf(book.keyOf(name, url)))).size;
  assert.deepEqual([shared(), exits()], [{ b: ['twin'], twin: ['b'] }, 3], 'the same login is the same exit');
  for (const [name, ip] of [['a', ABROAD], ['b', '203.0.113.21'], ['c', '203.0.113.22']]) book.note(name, geo(ip, ip));
  assert.deepEqual([shared(), exits()], [{ b: ['twin'], twin: ['b'] }, 3], 'three addresses were seen');
  book.note('c', geo(ABROAD, ABROAD));
  assert.deepEqual([shared().a, exits()], [['c'], 2], 'the gateway sends both out at one address');
});

test('#137: the check can be left out with the other address checks', async t => {
  const { book, give, asked } = rig(t, { network: { checkEgress: false }, leavesFrom: { 7001: ABROAD, 7002: ABROAD } });
  await give('first', port(7001)); book.note('first', geo(ABROAD, ABROAD));
  await give('second', port(7002));
  assert.deepEqual(asked, []);
  await assert.rejects(give('third', port(7002)), { code: 'EXIT_IN_USE' });
});

test('#137: profiles that shared an exit before go on, can be edited, and are marked', async t => {
  const { s, config, book, give } = rig(t, { profiles: { a: { proxy: port(7001) }, b: { proxy: port(7001) }, c: { proxy: port(7001) } } });
  assert.deepEqual(sharedExits(config, book).get('a'), { id: sharedExits(config, book).get('a')!.id, with: ['b', 'c'], measured: false, overLimit: true });
  await updateProfile(s, 'b', { label: 'Renamed', geo: 'JP' });
  await give('b', port(7001));
  assert.equal(config.profiles!.b.proxy, port(7001));
  await assert.rejects(give('d', port(7001)), error => { assert.deepEqual(names(error), ['a', 'b', 'c']); return /maxProfilesPerExit to 4 /.test(String(error)); });
});

test('#137: with a higher limit the exit takes that many', async t => {
  const { give, config, book } = rig(t, { network: { maxProfilesPerExit: 2 }, profiles: { a: { proxy: port(7001) } } });
  await give('b', port(7001));
  assert.equal(sharedExits(config, book).get('a')!.overLimit, undefined, 'shown as a group, without the notice');
  await assert.rejects(give('c', port(7001)), { code: 'EXIT_IN_USE' });
  for (const value of [0, 1.5, '2', 101]) assert.throws(() => networkSettings({ maxProfilesPerExit: value }), /network\.maxProfilesPerExit: expected a whole number from 1 to 100/);
  assert.equal('maxProfilesPerExit' in networkSettings({}), false);
});

test('#137: the connection of this computer is no exit that is handed out', async t => {
  const { give, config, book, s } = rig(t, { proxy: { default: port(7001) }, profiles: { a: {}, b: {} } });
  for (const name of ['a', 'b', 'c']) for (const way of ['direct', 'system']) await give(name, way);
  await updateProfile(s, 'd', { label: 'No route of its own' });
  await give('e', port(7001));
  const shared = sharedExits(config, book);
  assert.deepEqual(shared.get('e')!.with, ['default', 'd'], 'shown all the same');
  assert.equal([...shared.values()].some(item => item.overLimit), false);
});

test('#137: proxies that send domestic sites straight are two exits, though one group for the limits', async t => {
  const { book, config, give } = rig(t, { profiles: { a: { proxy: port(7001) }, b: { proxy: port(7002) } } });
  book.note('a', geo(ABROAD, HOME)); book.note('b', geo('203.0.113.10', HOME));
  const shared = sharedExits(config, book);
  assert.deepEqual([shared.get('a')!.with, shared.get('a')!.overLimit], [['b'], undefined]);
  await give('b', 'direct');
  await give('b', port(7002));
});

/** Three nodes, two of them in the US. `down` do not answer. */
function fakePool(down: string[] = []) {
  const all = [{ id: 'n1', name: 'US 1', region: 'US' }, { id: 'n2', name: 'US 2', region: 'US' }, { id: 'n3', name: 'JP 1', region: 'JP' }], on = new Map<string, string>(), served = new Set<string>();
  const match = (selector: string) => all.filter(({ name, region }) => selector === 'auto' || selector === `region:${region}` || selector === name);
  return {
    on, served, selected: (name: string) => on.get(name), status: () => ({ state: 'running' }), has: (selector: string) => match(selector).length > 0, nodesOf: (selector: string) => match(selector).map(({ id }) => id),
    serves: (name: string) => served.has(name), setRoute(name: string, selector?: string) { if (selector === undefined) { on.delete(name); served.delete(name); } }, endpoint: async () => 1,
    capture(name: string) { const id = on.get(name); return async () => { if (id) on.set(name, id); }; },
    async reroute(name: string, selector: string) {
      const free = match(selector).filter(({ id }) => !down.includes(id)), taken = new Set([...on].filter(([other]) => other !== name).map(([, id]) => id));
      const node = free.find(({ id }) => !taken.has(id)) ?? free[0];
      if (!node) return undefined;
      on.set(name, node.id);
      return { node: node.name, delay: 10 };
    }
  };
}

test('#137: in the pool a node in use is refused, and a region only when all of its nodes are', async t => {
  const pool = fakePool(), { give, s } = rig(t, { pool, network: { nodes: ['http://u:p@node.example:1#x'] } });
  const settle = (name: string, id: string) => { pool.on.set(name, id); pool.served.add(name); };
  await give('a', 'pool:US 1');
  await assert.rejects(give('b', 'pool:US 1'), error => { assert.deepEqual(names(error), ['a']); return /node "US 1" already serves profile a/.test(String(error)); }, 'also before the pool has put the first on it');
  settle('a', 'n1');
  await assert.rejects(give('b', 'pool:US 1'), { code: 'EXIT_IN_USE' });
  await give('b', 'pool:region:US'); settle('b', 'n2');
  await assert.rejects(give('c', 'pool:region:US'), /every node of "region:US" already serves profile/);
  await give('c', 'pool:auto'); settle('c', 'n3');
  await assert.rejects(give('d', 'pool:auto'), { code: 'EXIT_IN_USE' });
  assert.deepEqual(Object.keys(s.config.profiles!), ['a', 'b', 'c']);
});

test('#137: a move inside the pool that ends on a node of others is taken back', async t => {
  const pool = fakePool(['n2']), { give, config } = rig(t, { pool, network: { nodes: ['http://u:p@node.example:1#x'] }, profiles: { a: { proxy: 'pool:US 1' }, b: { proxy: 'pool:JP 1' } } });
  pool.on.set('a', 'n1'); pool.on.set('b', 'n3'); pool.served.add('a').add('b');
  await assert.rejects(give('b', 'pool:region:US'), /the only node that answers already serves profile a/);
  assert.equal(pool.on.get('b'), 'n3');
  assert.equal(config.profiles!.b.proxy, 'pool:JP 1');
});

test('#137: of two profiles that ask for one exit at once, one gets it', async t => {
  const { give, saved } = rig(t, { profiles: { other: { proxy: port(7009) } }, leavesFrom: { 7001: ABROAD, 7002: ABROAD } });
  const done = await Promise.allSettled([give('a', port(7001)), give('b', port(7002)), give('c', port(7001))]);
  assert.equal(done.filter(({ status }) => status === 'fulfilled').length, 1, JSON.stringify(done.map(({ status }) => status)));
  assert.equal(Object.keys(saved()).length, 2);
});

test('#137: a token limited to some profiles learns that others are there, not which', async t => {
  const { give, config, book } = rig(t, { profiles: { mine: { proxy: port(7001) }, secret: { proxy: port(7001) } }, network: { maxProfilesPerExit: 2 } });
  const principal = { tokenId: 't', profiles: ['mine', 'next'], scopes: ['read', 'act'] } as unknown as Principal;
  await withAccess({ principal }, async () => {
    assert.equal(sharedExits(config, book).has('mine'), false);
    await assert.rejects(give('next', port(7001)), error => { assert.deepEqual(names(error), ['mine']); assert.ok(!String(error).includes('secret')); return /mine and 1 profile you cannot see/.test(String(error)); });
  });
});

test('#137: the path of a proxy is read without a browser and leaves nothing open', async t => {
  const seen: string[] = [], proxy = createServer((req, res) => { seen.push(req.url!); res.end('当前 IP：198.51.100.7  来自于：中国'); });
  await new Promise<void>(done => proxy.listen(0, '127.0.0.1', done));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const root = mkdtempSync(join(tmpdir(), 'wm-137-'));
  t.after(() => removeDir(root));
  const engines = new ExternalEnginePool({ browser: { userDataDir: root }, storage: { dataDir: root } } as unknown as AppConfig, async () => 0);
  const path = await engines.pathOver({ kind: 'proxy', scheme: 'http', host: '127.0.0.1', port: (proxy.address() as AddressInfo).port });
  assert.match(await path!.read('http://echo.example/'), /198\.51\.100\.7/);
  await path!.done?.();
  assert.deepEqual(seen, ['http://echo.example/']);
  assert.equal(await engines.pathOver({ kind: 'proxy', scheme: 'socks4', host: '127.0.0.1', port: 1 }), undefined, 'Node cannot take it, so it is not checked');
  assert.equal(existsSync(join(root, 'profiles')), false);
});
