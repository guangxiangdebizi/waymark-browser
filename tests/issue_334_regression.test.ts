import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import type { AppConfig } from '../src/types.js';
import { echoReader, GEO_ECHO_URLS, hostGeo, parseGeoEcho, probeEgressGeo, TRACE_URL } from '../src/browser/network/egressGeo.js';
import { openExits, type ExitMemory } from '../src/browser/network/exits.js';
import { idleEcho } from '../src/browser/network/idleEcho.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { personaFile, type PersonaGeo } from '../src/browser/persona/PersonaCatalog.js';
import { networkSettings } from '../src/core/networkSettings.js';
import { removeDir } from './fixtures/removeDir.js';

// #334: ipinfo.io and ipapi.co count the questions of an address and then refuse it for a day. What one of them said once
// of a network is kept, so that only a new one is asked about, and GeoJS is asked where ipinfo.io refuses.

const HOST = hostGeo('zh-CN', 'Asia/Shanghai'), DAY = 86_400_000;
const NEW_YORK = '{"ip":"198.51.100.7","country":"US","timezone":"America/New_York","loc":"40.7143,-74.0060"}';
const REFUSAL = { ipinfo: '{"status":429,"error":{"title":"Rate limit hit","message":"Upgrade"}}', ipapi: '{"error":true,"reason":"RateLimited","message":"Too many"}' };
const roots: string[] = [];
after(() => { for (const root of roots) removeDir(root); });

/** An exit as the services see it. */
function line(answers: { trace?: string | null; ipinfo?: string; geojs?: string; ipapi?: string; ipip?: string }) {
  const asked: string[] = [];
  const read = async (url: string) => {
    const name = url === TRACE_URL ? 'trace' : url.includes('ipinfo') ? 'ipinfo' : url.includes('geojs') ? 'geojs' : url.includes('ipapi') ? 'ipapi' : 'ipip';
    asked.push(name);
    const text = answers[name];
    if (text === null) return await new Promise<string>(() => undefined);
    if (text === undefined) throw new Error('no answer');
    return text;
  };
  return { read, asked, count: (name: string) => asked.filter(item => item === name).length };
}
const trace = (ip: string, country = 'US') => `fl=1\nip=${ip}\nts=1\nloc=${country}\ntls=TLSv1.3\n`;

function instance(network: AppConfig['network'] | object = {}, known?: ExitMemory) {
  const root = mkdtempSync(join(tmpdir(), 'wm-334-'));
  roots.push(root);
  const profiles = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(name => [name, { proxy: 'http://127.0.0.1:7890' }]));
  const config = { browser: { userDataDir: root }, network, profiles } as unknown as AppConfig, book = openExits(config);
  let memory: ExitMemory | undefined;
  book.bind(known, next => { memory = structuredClone(next); });
  const start = async (profile: string, read: (url: string) => Promise<string>, node?: string) => {
    const { identity } = await launchIdentity({ config, profile, engine: 'chrome', host: HOST, read, budgetMs: 1000, ...(node ? { poolNode: () => node } : {}) });
    assert(identity.mode === 'persona');
    return identity.persona.geo;
  };
  const file = (profile: string) => personaFile(join(root, 'profiles', profile));
  /** Changes what persona.json has of the place. */
  const edit = (profile: string, change: (geo: PersonaGeo) => void) => { const persona = JSON.parse(readFileSync(file(profile), 'utf8')); change(persona.geo); writeFileSync(file(profile), JSON.stringify(persona)); };
  return { config, book, start, edit, memory: () => memory!, forget: () => { if (memory) book.bind({ ...memory, places: {} }, next => { memory = structuredClone(next); }); } };
}

test('#334: twenty starts of five accounts behind one exit ask for its place once, and no address is kept readable', async () => {
  const at = line({ trace: trace('198.51.100.7'), ipinfo: NEW_YORK }), here = instance();
  for (let round = 0; round < 4; round++) for (const profile of ['a', 'b', 'c', 'd', 'e']) assert.equal((await here.start(profile, at.read)).timezone, 'America/New_York');
  assert.deepEqual([at.count('ipinfo'), at.count('ipapi'), at.count('trace')], [1, 0, 20]);
  assert.equal(Object.keys(here.memory().places!).length, 1);
  assert(!JSON.stringify(here.memory()).includes('198.51.100.7'));
  const later = instance({}, here.memory()), refused = line({ trace: trace('198.51.100.7'), ...REFUSAL });
  const geo = await later.start('a', refused.read);
  assert.deepEqual([geo.timezone, geo.coords !== undefined, refused.count('ipinfo')], ['America/New_York', true, 0], 'also after a restart, with the point of the city');
});

test('#334: a new account behind a measured exit has its time zone while everybody refuses, also when only ipip.net answers', async () => {
  const here = instance();
  await here.start('a', line({ trace: trace('198.51.100.7'), ipinfo: NEW_YORK }).read);
  assert.equal((await here.start('b', line({ trace: trace('198.51.100.7'), ...REFUSAL }).read)).timezone, 'America/New_York');
  assert.equal((await here.start('c', line({ ipip: '当前 IP：198.51.100.7  来自于：美国 纽约州', ...REFUSAL }).read)).timezone, 'America/New_York');
});

test('#334: a new address is asked about at once, each refusal is told, and Cloudflare still names the country', async () => {
  const here = instance(), refusals: string[] = [];
  here.book.onRefused = service => { refusals.push(service); };
  const berlin = line({ trace: trace('203.0.113.9', 'DE'), ...REFUSAL });
  assert.deepEqual([(await here.start('a', berlin.read)).country, refusals], ['DE', ['ipinfo.io', 'ipapi.co']]);
  assert.deepEqual(here.memory().places ?? {}, {}, 'a country alone is no place');
  await here.start('b', line({ trace: trace('203.0.113.9', 'DE'), ipinfo: '{"ip":"203.0.113.9","country":"DE","timezone":"Europe/Berlin"}' }).read);
  assert.equal((await here.start('c', berlin.read)).timezone, 'Europe/Berlin');
  assert.equal(refusals.length, 2);
});

test('#334: an exit that takes another address of its network each time, or IPv6 for one site and IPv4 for the next, has one place', async () => {
  const here = instance(), started = async (profile: string, address: string, country = 'US') => {
    const at = line({ trace: trace(address, country), ipinfo: NEW_YORK });
    assert.equal((await here.start(profile, at.read)).timezone, 'America/New_York');
    return at.count('ipinfo');
  };
  assert.deepEqual([await started('a', '198.51.100.7'), await started('b', '198.51.100.201'), await started('c', '2001:db8:7:1::5'), await started('d', '2001:db8:7:2::9')], [1, 0, 1, 0]);
  assert.equal(await started('e', '203.0.113.9', 'DE'), 1);
  assert.equal(await started('e', '203.0.113.9', 'DE'), 1, 'two countries are two exits, so what was said of the one is not kept for the other');
  assert(!/198\.51|2001:db8/.test(JSON.stringify(here.memory())));
});

test('#334: GeoJS names the place where ipinfo.io refuses; it writes its numbers as text', async () => {
  const geojs = '{"ip":"203.0.113.9","country":"Germany","country_code":"DE","timezone":"Europe/Berlin","latitude":"52.5200","longitude":"13.4050"}';
  assert.deepEqual(parseGeoEcho(geojs), { ip: '203.0.113.9', country: 'DE', timezone: 'Europe/Berlin', coords: { latitude: 52.52, longitude: 13.405 } });
  assert.equal(parseGeoEcho('{"ip":"203.0.113.9","country_code":"DE","latitude":"nil","longitude":""}')?.coords, undefined);
  const here = instance(), at = line({ trace: trace('203.0.113.9', 'DE'), ...REFUSAL, geojs });
  assert.equal((await here.start('a', at.read)).timezone, 'Europe/Berlin');
  assert.deepEqual([at.count('geojs'), at.count('ipapi')], [1, 0]);
});

test('#334: a refusal is known by what the reader says of it, with a fetch and in a browser', async () => {
  const { book } = instance(), refusals: string[] = [];
  book.onRefused = service => { refusals.push(service); };
  const server = createServer((_request, response) => { response.statusCode = 429; response.end('{"error":true}'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    for (const read of [echoReader(fetch, 2000), idleEcho({}, 2000)]) await probeEgressGeo(url => read(origin + new URL(url).hostname), 2000, book.places);
  } finally { await new Promise(resolve => server.close(resolve)); }
  assert.deepEqual(refusals, [...GEO_ECHO_URLS, ...GEO_ECHO_URLS].map(url => new URL(url).hostname));
});

test('#334: a service that is silent about the address costs a quarter of the time and not the place', async () => {
  const { book } = instance(), started = Date.now(), alive = setTimeout(() => undefined, 5000);
  const seen = await probeEgressGeo(line({ trace: null, ipinfo: NEW_YORK }).read, 4000, book.places);
  clearTimeout(alive);
  assert.equal(seen.international?.timezone, 'America/New_York');
  assert(Date.now() - started < 2500);
});

test('#334: a place counts for a week, or for as long as the settings say', async () => {
  const here = instance();
  await here.start('a', line({ trace: trace('198.51.100.7'), ipinfo: NEW_YORK }).read);
  const aged = (days: number): ExitMemory => ({ ...here.memory(), places: Object.fromEntries(Object.entries(here.memory().places!).map(([key, place]) => [key, { ...place, at: Date.now() - days * DAY }])) });
  const asks = async (network: object, days: number) => {
    const at = line({ trace: trace('198.51.100.7'), ipinfo: NEW_YORK });
    await instance(network, aged(days)).start('a', at.read);
    return at.count('ipinfo');
  };
  assert.deepEqual([await asks({}, 6), await asks({}, 8), await asks({ placeDays: 30 }, 8), await asks({ placeDays: 0 }, 0)], [0, 1, 0, 1]);
  assert.equal(networkSettings({ placeDays: 0 }).placeDays, 0);
  assert.equal(networkSettings({}).placeDays, undefined);
  for (const placeDays of [-1, 1.5, '7']) assert.throws(() => networkSettings({ placeDays }), /network\.placeDays/);
});

// ipinfo.io has the address in Toronto and GeoJS in Chicago, and Cloudflare says what it says every day.
const TORONTO = '{"ip":"198.51.100.7","country":"CA","timezone":"America/Toronto","loc":"43.7001,-79.4163"}', CHICAGO = '{"ip":"198.51.100.7","country":"United States","country_code":"US","timezone":"America/Chicago","latitude":"41.88","longitude":"-87.63"}';
const place = ({ country, timezone, locale, coords }: PersonaGeo) => ({ country, timezone, locale, coords });

test('#334: an account stays where it was measured while the services disagree about its exit, with its languages and its point', async () => {
  // Over IPv6 and IPv4 too: Cloudflare sees the one address, the services the other.
  for (const [what, address, node] of [['one address', '198.51.100.7', undefined], ['IPv6 and IPv4', '2001:db8:7:1::5', undefined], ['a pool node', '198.51.100.7', 'node-1']] as const) {
    const here = instance({ placeDays: 0 }), first = place(await here.start('a', line({ trace: trace(address), ipinfo: TORONTO }).read, node));
    assert.deepEqual([first.country, first.timezone, first.coords !== undefined], ['CA', 'America/Toronto', true], what);
    for (const answers of [{ ...REFUSAL, geojs: CHICAGO }, REFUSAL, { ...REFUSAL, geojs: CHICAGO }]) {
      here.forget();
      assert.deepEqual(place(await here.start('a', line({ trace: trace(address), ...answers }).read, node)), first, `${what}: ${Object.keys(answers).join()}`);
    }
    // What the service that named it says counts, whatever it is.
    assert.equal((await here.start('a', line({ trace: trace(address), ipinfo: NEW_YORK }).read, node)).timezone, 'America/New_York', what);
  }
});

test('#334: an account goes along when its exit is in another country, whoever says so', async () => {
  const berlin = '{"ip":"203.0.113.9","country":"Germany","country_code":"DE","timezone":"Europe/Berlin"}';
  for (const answers of [{ ...REFUSAL, geojs: berlin }, REFUSAL]) {
    const here = instance();
    await here.start('a', line({ trace: trace('198.51.100.7'), ipinfo: TORONTO }).read);
    const { country, timezone } = await here.start('a', line({ trace: trace('203.0.113.9', 'DE'), ...answers }).read);
    assert.deepEqual([country, timezone], ['DE', 'Europe/Berlin']);
  }
});

test('#334: an account of 0.38, where nobody noted who had named its place, does not move with the first other service either', async () => {
  const here = instance(), old = async (answers: Parameters<typeof line>[0]) => {
    here.forget();
    await here.start('a', line({ trace: trace('198.51.100.7'), ipinfo: NEW_YORK }).read);
    here.edit('a', geo => { delete geo.by; delete geo.said; });
    here.forget();
    return (await here.start('a', line({ trace: trace('198.51.100.7'), ...answers }).read)).timezone;
  };
  assert.equal(await old({ ...REFUSAL, geojs: CHICAGO }), 'America/New_York');
  assert.equal(await old({ ipinfo: CHICAGO.replace('"United States"', '"US"') }), 'America/Chicago', 'ipinfo.io was the first to be asked then, too');
});

test('#356: an account of 0.38 stays also when only Cloudflare answers at its first start, and one that was given a zone by a guess is put right', async () => {
  const at = trace('198.51.100.7');
  for (const [had, after] of [['America/New_York', 'America/New_York'], ['America/Los_Angeles', 'America/Chicago']]) {
    const here = instance({ placeDays: 0 }), start = async (answers: Parameters<typeof line>[0]) => { here.forget(); return (await here.start('a', line({ trace: at, ...answers }).read)).timezone; };
    // Without a service that names a zone an older version took the one of the table, or that of the computer (#318).
    await start({ ipinfo: NEW_YORK });
    here.edit('a', geo => { delete geo.by; delete geo.said; geo.timezone = had; });
    assert.equal(await start(REFUSAL), had, 'nobody names another zone');
    assert.equal(await start({ ...REFUSAL, geojs: CHICAGO }), after);
    assert.equal(await start(REFUSAL), after);
  }
  // Los Angeles is no guess where a service says the same: the account keeps its point, too.
  const here = instance({ placeDays: 0 }), LOS_ANGELES = '{"ip":"198.51.100.7","country_code":"US","timezone":"America/Los_Angeles","latitude":"33.9","longitude":"-118.4"}';
  await here.start('a', line({ trace: at, ipinfo: '{"ip":"198.51.100.7","country":"US","timezone":"America/Los_Angeles","loc":"34.0522,-118.2437"}' }).read);
  here.edit('a', geo => { delete geo.by; delete geo.said; });
  here.forget();
  const was = place(await here.start('a', line({ trace: at, ...REFUSAL }).read));
  for (const geojs of [LOS_ANGELES, CHICAGO]) { here.forget(); assert.deepEqual(place(await here.start('a', line({ trace: at, ...REFUSAL, geojs }).read)), was); }
});

test('#334: a service that knows only the country of an address names no place in it', async () => {
  const kansas = '{"ip":"198.51.100.7","country":"United States","country_code":"US","timezone":"America/Chicago","latitude":"37.751","longitude":"-97.822","accuracy":1000}';
  assert.deepEqual(parseGeoEcho(kansas), { ip: '198.51.100.7', country: 'US' });
  assert.deepEqual(parseGeoEcho('{"ip":"198.51.100.7","city":null,"region":null,"country_code":"US","timezone":"America/Chicago","latitude":37.751,"longitude":-97.822}'), { ip: '198.51.100.7', country: 'US' }, 'ipapi.co');
  assert.deepEqual(parseGeoEcho('{"ip":"203.0.113.9","country_code":"JP","timezone":"Asia/Tokyo","latitude":"35.69","longitude":"139.69","accuracy":1000}'), { ip: '203.0.113.9', country: 'JP', timezone: 'Asia/Tokyo' }, 'a country with one zone has that one everywhere');
  assert.equal(parseGeoEcho('{"ip":"192.0.2.1","country_code":"US","region":"Virginia","city":"Manassas","timezone":"America/New_York","latitude":"38.7493","longitude":"-77.4719","accuracy":1000}')?.timezone, 'America/New_York', 'a city is a place, however wide the circle');
  // An account at such an exit keeps the zone it has, and a new one is told by the next service.
  const here = instance({ placeDays: 0 }), at = trace('198.51.100.7');
  await here.start('a', line({ trace: at, ipinfo: NEW_YORK }).read);
  here.forget();
  assert.equal((await here.start('a', line({ trace: at, ...REFUSAL, geojs: kansas }).read)).timezone, 'America/New_York');
  assert.equal((await here.start('b', line({ trace: at, ...REFUSAL, geojs: kansas }).read)).timezone, 'America/Los_Angeles', 'as where nobody names one');
});

test('#334: a zone that only Cloudflare\'s country gave is replaced by the first that a service names, in that country', async () => {
  const here = instance();
  assert.equal((await here.start('a', line({ trace: trace('198.51.100.7'), ...REFUSAL }).read)).timezone, 'America/Los_Angeles');
  assert.equal((await here.start('a', line({ trace: trace('198.51.100.7'), ...REFUSAL, geojs: CHICAGO }).read)).timezone, 'America/Chicago');
  here.forget();
  assert.equal((await here.start('a', line({ trace: trace('198.51.100.7'), ipinfo: TORONTO }).read)).timezone, 'America/Chicago', 'another country is what they disagree about');
});

test('#334: what was said of an address long ago holds while everybody refuses, unless somebody else has the address by now', async () => {
  const before = instance();
  await before.start('a', line({ trace: trace('198.51.100.7'), ipinfo: NEW_YORK }).read);
  const aged = { ...before.memory(), places: Object.fromEntries(Object.entries(before.memory().places!).map(([key, place]) => [key, { ...place, at: Date.now() - 8 * DAY }])) };
  assert.equal((await instance({}, aged).start('b', line({ trace: trace('198.51.100.7'), ...REFUSAL }).read)).timezone, 'America/New_York');
  assert.equal((await instance({}, before.memory()).start('b', line({ trace: trace('198.51.100.7', 'DE'), ...REFUSAL }).read)).timezone, 'Europe/Berlin');
});

test('#334: the listing calls it no drift where another service has another place for the exit', async () => {
  identityLedger.clear();
  const here = instance(), drifts: unknown[] = [], at = line({ trace: trace('198.51.100.7'), ...REFUSAL, geojs: CHICAGO });
  await here.start('a', line({ trace: trace('198.51.100.7'), ipinfo: TORONTO }).read);
  here.forget();
  Object.assign(here.config.network!, { checkEgress: true, checkDns: false });
  const report = new ProfileReport(here.config, { counts: async () => new Map([['a', 1]]), route: () => undefined, sessionFetch: () => (async (url: string) => new Response(await at.read(String(url)))) as unknown as typeof fetch, openContext: () => undefined, geoDrift: detail => { drifts.push(detail); } });
  const [row] = await report.list('a') as Array<{ geoAlignment: string; persona?: { timezone: string }; egress?: { countries: { international: string | null } } }>;
  assert.deepEqual([row.geoAlignment, row.persona?.timezone, row.egress?.countries.international, drifts], ['aligned', 'America/Toronto', 'US', []]);
});
