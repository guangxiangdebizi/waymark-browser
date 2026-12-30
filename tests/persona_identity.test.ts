import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { chromium } from 'playwright-core';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { alignGeo, hostGeo, parseDomesticEcho, parseGeoEcho, probeEgressGeo, type EgressGeo } from '../src/browser/network/egressGeo.js';
import { ProfileReport } from '../src/browser/network/ProfileReport.js';
import { chromeBrandLists, hostUserAgentOverride, withChromeVersion } from '../src/browser/persona/engineUa.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { bindPersonaToEngine, decidePersonaMode, hasBrowsingData, PERSONA_MODE_FILE, presentedBefore, readPersonaMode, resetPersonaMode, resolveIdentity } from '../src/browser/persona/IdentityResolver.js';
import { geoForRegion, loadOrCreatePersona, peekPersona, personaFile } from '../src/browser/persona/PersonaCatalog.js';
import { buildPersonaInitScript, personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { loadConfig } from '../src/config.js';
import { identitySettings, ProfileConfigError, profileSettings } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

/** Issue #15: one module decides a profile's identity; the listing only reads; the init script covers the window instance. */
const temp = (name: string) => mkdtempSync(join(tmpdir(), `wm-identity-${name}-`));
const seedCookies = (dir: string) => { mkdirSync(join(dir, 'Network'), { recursive: true }); writeFileSync(join(dir, 'Network', 'Cookies'), 'SQLite format 3\0'); };
const configAt = (root: string, extra: Record<string, unknown> = {}) => ({ settingsFile: join(root, 'settings.json'), browser: { userDataDir: root }, network: { checkEgress: false }, ...extra }) as unknown as AppConfig;
const HOST = hostGeo('en-US', 'America/New_York');
const egress = (domestic: EgressGeo['domestic'], international: EgressGeo['international']): EgressGeo =>
  ({ domestic, international, mismatch: domestic && international ? domestic.ip !== international.ip : null, observedAt: new Date().toISOString() });

test('auto is decided once and kept: a fresh session gets its Persona, a session that browsed keeps the host', () => {
  const root = temp('decide');
  try {
    const fresh = join(root, 'fresh');
    mkdirSync(join(fresh, 'Local Storage', 'leveldb'), { recursive: true });
    writeFileSync(join(fresh, 'Local Storage', 'leveldb', '000003.log'), '');
    assert.equal(hasBrowsingData(fresh), false, 'what Chromium creates on its own is not browsing data');
    assert.deepEqual(decidePersonaMode('auto', fresh, { persist: false }).mode, 'persona');
    assert.equal(existsSync(join(fresh, PERSONA_MODE_FILE)), false, 'persist:false writes nothing');
    const first = decidePersonaMode('auto', fresh, { persist: true, now: new Date('2026-12-01T00:00:00Z') });
    assert.deepEqual(first, { mode: 'persona', decidedAt: '2026-12-01T00:00:00.000Z', reason: 'fresh-profile', version: 1 });
    assert.deepEqual(JSON.parse(readFileSync(join(fresh, PERSONA_MODE_FILE), 'utf8')), first);
    seedCookies(fresh);
    assert.deepEqual(decidePersonaMode('auto', fresh), first, 'browsing under the Persona later does not change the decision');

    for (const seed of [seedCookies, (dir: string) => { mkdirSync(join(dir, 'Local Storage', 'leveldb'), { recursive: true }); writeFileSync(join(dir, 'Local Storage', 'leveldb', '000005.ldb'), 'x'); },
      (dir: string) => { mkdirSync(join(dir, 'IndexedDB', 'https_example.com_0.indexeddb.leveldb'), { recursive: true }); }]) {
      const legacy = mkdtempSync(join(root, 'legacy-'));
      seed(legacy);
      assert.equal(hasBrowsingData(legacy), true);
      assert.deepEqual([decidePersonaMode('auto', legacy).mode, decidePersonaMode('auto', legacy).reason], ['host', 'legacy-identity']);
    }
  } finally { removeDir(root); }
});

test('on and off override the stored decision and are kept; retire resets the profile to its Persona', () => {
  const root = temp('override');
  try {
    seedCookies(root);
    assert.equal(decidePersonaMode('auto', root).reason, 'legacy-identity');
    assert.deepEqual([decidePersonaMode('on', root).mode, readPersonaMode(root)?.reason], ['persona', 'config-on']);
    assert.equal(decidePersonaMode('auto', root).mode, 'persona', 'a later auto keeps what the profile showed');
    assert.deepEqual([decidePersonaMode('off', root).mode, readPersonaMode(root)?.reason], ['host', 'config-off']);
    assert.equal(decidePersonaMode('auto', root).mode, 'host');
    assert.deepEqual([resetPersonaMode(root).mode, readPersonaMode(root)?.reason], ['persona', 'retired']);
    assert.deepEqual(decidePersonaMode('auto', root).reason, 'retired');
  } finally { removeDir(root); }
});

test('auto keeps the Persona of a profile that signed in under it on another engine before 0.17', () => {
  const root = temp('engines');
  try {
    // chrome/edge keep their session in <engine folder>/Default, camoufox/firefox at the top of theirs.
    const chromeOnly = join(root, 'chrome-only');
    seedCookies(join(chromeOnly, 'engine-chrome', 'Default'));
    assert.deepEqual(presentedBefore(chromeOnly), { host: false, persona: true });
    assert.deepEqual([decidePersonaMode('auto', chromeOnly).mode, readPersonaMode(chromeOnly)?.reason], ['persona', 'legacy-persona']);
    const gecko = join(root, 'gecko');
    mkdirSync(join(gecko, 'engine-camoufox', 'storage', 'default', 'https+++example.com'), { recursive: true });
    assert.equal(decidePersonaMode('auto', gecko, { persist: false }).reason, 'legacy-persona');
    const launchedOnly = join(root, 'launched-only');
    mkdirSync(join(launchedOnly, 'engine-chrome', 'Default'), { recursive: true });
    assert.equal(decidePersonaMode('auto', launchedOnly, { persist: false }).reason, 'fresh-profile', 'an engine folder that never browsed is not evidence');

    // Both identities were shown (the desktop app's tabs first, then chrome): the engine the profile is set to decides.
    const config = configAt(root, { profiles: { ops: { engine: 'chrome' }, mixed: {}, routed: { engine: 'auto' } } });
    for (const name of ['ops', 'mixed', 'routed']) {
      seedCookies(join(root, 'profiles', name));
      seedCookies(join(root, 'profiles', name, 'engine-chrome', 'Default'));
      assert.deepEqual(presentedBefore(join(root, 'profiles', name)), { host: true, persona: true });
    }
    const ops = resolveIdentity(config, 'ops', { engineChrome: '156.0.8078.96' });
    assert.deepEqual([ops.mode, ops.reason], ['persona', 'legacy-persona']);
    assert.deepEqual(resolveIdentity(config, 'mixed'), { mode: 'host', reason: 'legacy-identity' });
    assert.deepEqual(resolveIdentity(config, 'routed'), { mode: 'host', reason: 'legacy-identity' });
    assert.equal(resolveIdentity(config, 'ops').reason, 'legacy-persona', 'kept on the next start');
  } finally { removeDir(root); }
});

test('#502: an account without a persona names the version of this computer when its sites know no other', () => {
  const root = temp('host-system'), at = (name: string, before?: object, persona?: object) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (before) writeFileSync(join(dir, PERSONA_MODE_FILE), JSON.stringify({ decidedAt: '2026-12-30T00:00:00.000Z', version: 1, ...before }));
    if (persona) writeFileSync(personaFile(dir), JSON.stringify(persona));
    return dir;
  };
  try {
    const fresh = at('fresh'), browsed = at('browsed'), known = at('known', { mode: 'host', reason: 'config-off' }), legacy = at('legacy', { mode: 'host', reason: 'legacy-identity' });
    seedCookies(browsed);
    assert.equal(decidePersonaMode('off', fresh, { persist: false }).mode, 'host');
    assert.equal(decidePersonaMode('off', fresh).ownSystem, true);
    seedCookies(fresh);
    assert.equal(decidePersonaMode('off', fresh).ownSystem, true, 'it stays so when the account has browsed');
    assert.equal(decidePersonaMode('auto', fresh).ownSystem, true, 'and when the setting goes back');
    const bytes = readFileSync(join(known, PERSONA_MODE_FILE), 'utf8');
    for (const [dir, what] of [[browsed, 'browsed before'], [known, 'of 0.43'], [legacy, 'of before the personas']] as const) assert.equal(decidePersonaMode('off', dir).ownSystem, undefined, what);
    assert.equal(readFileSync(join(known, PERSONA_MODE_FILE), 'utf8'), bytes);
    // An account that gives up its persona goes on with the version the persona had.
    const named = at('named', { mode: 'persona', reason: 'fresh-profile' }, { ownSystem: true }), told = at('told', { mode: 'persona', reason: 'fresh-profile' }, {});
    assert.deepEqual([decidePersonaMode('off', named).ownSystem, decidePersonaMode('off', told).ownSystem], [true, undefined]);
    const said = (system?: string) => hostUserAgentOverride('Chrome/156.0.8078.96', undefined, 'win32', 'x64', system)!.userAgentMetadata.platformVersion;
    assert.deepEqual([said('19.0.0'), said()], ['19.0.0', '15.0.0']);
  } finally { removeDir(root); }
});

test('persona and geo settings are validated, per profile and for the default profile', () => {
  const settings = profileSettings({ browser: { persona: 'off', geo: 'jp' }, profiles: { a: { geo: 'international' }, b: { persona: 'on', geo: 'host' } } });
  assert.deepEqual([settings.profiles.get('default')?.persona, settings.profiles.get('default')?.geo], ['off', 'JP']);
  assert.deepEqual([settings.profiles.get('a')?.persona, settings.profiles.get('a')?.geo], ['off', 'international'], 'declared profiles fall back to browser.*');
  assert.deepEqual(identitySettings({ profiles: { b: { persona: 'on', geo: 'host' } } }, 'b'), { persona: 'on', geo: 'host' });
  assert.deepEqual(identitySettings({}, 'default'), { persona: 'auto', geo: 'auto' });
  assert.throws(() => profileSettings({ profiles: { a: { persona: 'maybe' } } }), ProfileConfigError);
  assert.throws(() => profileSettings({ profiles: { a: { geo: 'XX' } } }), ProfileConfigError);
  assert.throws(() => profileSettings({ browser: { geo: 'mars' } } as never), ProfileConfigError);
});

test('browser.persona and browser.geo are read from the settings file, like browser.engine', () => {
  const dir = temp('settings');
  try {
    const form = join(dir, 'electron.json'), settings = join(dir, 'electron-settings.json');
    writeFileSync(form, JSON.stringify({ settingsFile: settings }));
    writeFileSync(settings, JSON.stringify({ browser: { persona: 'off', geo: 'host' }, profiles: { a: { persona: 'on' } } }));
    const config = loadConfig('desktop', { form, local: join(dir, 'none.json'), quiet: true });
    assert.deepEqual(identitySettings(config, 'default'), { persona: 'off', geo: 'host' });
    assert.deepEqual(identitySettings(config, 'a'), { persona: 'on', geo: 'host' });
  } finally { removeDir(dir); }
});

test('resolveIdentity: one decision for every engine; the persona follows the engine Chrome version without being rewritten', () => {
  const root = temp('resolve');
  try {
    const config = configAt(root, { profiles: { fresh: {}, legacy: {}, off: { persona: 'off' } } });
    seedCookies(join(root, 'profiles', 'legacy'));
    const peek = resolveIdentity(config, 'fresh', { persist: false });
    assert.equal(peek.mode, 'persona');
    assert.equal(existsSync(join(root, 'profiles', 'fresh')), false, 'deciding for the listing creates nothing');
    const electron = resolveIdentity(config, 'fresh', { engineChrome: '156.0.8078.96' });
    const edge = resolveIdentity(config, 'fresh', { engineChrome: '158.0.3901.12' });
    assert(electron.mode === 'persona' && edge.mode === 'persona');
    assert.equal(electron.persona.visitorId, edge.persona.visitorId, 'the same persona on every engine');
    assert.match(electron.persona.userAgent, /Chrome\/156\.0\.0\.0 Safari/);
    assert.equal(electron.persona.chromeMajor, '156');
    assert.deepEqual(electron.persona.brands, [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: '156' }, { brand: 'Google Chrome', version: '156' }]);
    assert.equal(edge.persona.fullVersionList.find(item => item.brand === 'Google Chrome')?.version, '158.0.3901.12');
    const stored = JSON.parse(readFileSync(personaFile(join(root, 'profiles', 'fresh')), 'utf8'));
    assert.equal(stored.chromeFullVersion, '156.0.8078.96', 'the first real version persists across a later engine change');
    assert.deepEqual(resolveIdentity(config, 'legacy'), { mode: 'host', reason: 'legacy-identity' });
    assert.deepEqual(resolveIdentity(config, 'off'), { mode: 'host', reason: 'config-off', ownSystem: true });
    assert.equal(bindPersonaToEngine(electron.persona, 'not-a-version'), electron.persona);
  } finally { removeDir(root); }
});

test('GREASE brands follow Chrome: 131 and 138 as real Chrome sends them; host UA cleaned of Electron', () => {
  assert.deepEqual(chromeBrandLists('131.0.6778.86').brands, [{ brand: 'Google Chrome', version: '131' }, { brand: 'Chromium', version: '131' }, { brand: 'Not_A Brand', version: '24' }]);
  assert.deepEqual(chromeBrandLists('138.0.7204.50').brands, [{ brand: 'Not)A;Brand', version: '8' }, { brand: 'Chromium', version: '138' }, { brand: 'Google Chrome', version: '138' }]);
  const host = hostUserAgentOverride('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) waymark-browser/0.17.0 Chrome/156.0.8078.96 Electron/45.3.0 Safari/537.36', '156.0.8078.96', 'win32', 'x64');
  assert(host);
  assert.equal(host.userAgent, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36');
  assert.deepEqual(host.userAgentMetadata.brands, [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: '156' }, { brand: 'Google Chrome', version: '156' }]);
});

test('egress echoes: ipinfo and ipapi JSON, the ipip.net text, a fallback in order, and a 4-second style budget', async () => {
  assert.deepEqual(parseGeoEcho('{"ip":"203.0.113.5","city":"Tokyo","country":"JP","timezone":"Asia/Tokyo"}'), { ip: '203.0.113.5', country: 'JP', timezone: 'Asia/Tokyo' });
  assert.deepEqual(parseGeoEcho('{"ip":"198.51.100.7","country":"United States","country_code":"US","timezone":"America/Chicago"}'), { ip: '198.51.100.7', country: 'US', timezone: 'America/Chicago' });
  assert.equal(parseGeoEcho('<html>rate limited</html>'), null);
  assert.deepEqual(parseDomesticEcho('当前 IP：192.0.2.4  来自于：中国 上海 上海  移动'), { ip: '192.0.2.4', country: 'CN' });
  const asked: string[] = [];
  const geo = await probeEgressGeo(async url => {
    asked.push(url);
    if (url.includes('ipinfo')) throw new Error('blocked');
    if (url.includes('ipapi')) return '{"ip":"198.51.100.7","country_code":"US","timezone":"America/Los_Angeles"}';
    return '当前 IP：198.51.100.7  来自于：美国 加利福尼亚州';
  }, 1000);
  assert.deepEqual([geo.domestic?.country, geo.international?.country, geo.international?.timezone, geo.mismatch], ['US', 'US', 'America/Los_Angeles', false]);
  assert.deepEqual(asked.filter(url => !url.includes('ipip')), ['https://ipinfo.io/json', 'https://get.geojs.io/v1/ip/geo.json', 'https://ipapi.co/json/']);
  const started = Date.now();
  const alive = setTimeout(() => undefined, 5000); // the budget timer is unref'd: it never keeps a process alive by itself
  const silent = await probeEgressGeo(() => new Promise(() => undefined), 200);
  clearTimeout(alive);
  assert(Date.now() - started < 1000);
  assert.deepEqual([silent.domestic, silent.international, silent.mismatch], [null, null, null]);
});

test('alignGeo: the echo time zone, the pool region, explicit settings, and no auto-alignment on a split egress', () => {
  const current = geoForRegion('CN', 'default');
  const us = egress({ ip: '198.51.100.7', country: 'US' }, { ip: '198.51.100.7', country: 'US', timezone: 'America/Chicago' });
  const aligned = alignGeo({ setting: 'auto', egress: us, host: HOST, current });
  assert.deepEqual([aligned.alignment, aligned.geo.country, aligned.geo.timezone, aligned.geo.source, aligned.changed], ['aligned', 'US', 'America/Chicago', 'ip', true]);
  const dualStack = alignGeo({ setting: 'auto', egress: egress({ ip: '198.51.100.7', country: 'JP' }, { ip: '2001:db8::7', country: 'JP', timezone: 'Asia/Tokyo' }), host: HOST, current });
  assert.deepEqual([dualStack.alignment, dualStack.geo.country], ['aligned', 'JP']);
  const split = alignGeo({ setting: 'auto', egress: egress({ ip: '192.0.2.4', country: 'CN' }, { ip: '198.51.100.7', country: 'US', timezone: 'America/Los_Angeles' }), host: HOST, current });
  assert.deepEqual([split.alignment, split.geo, split.countries], ['ambiguous-split-egress', HOST, { domestic: 'CN', international: 'US' }]);
  // #60: the measured exit beats the node's name; the name decides only without a measurement.
  const mislabeled = alignGeo({ setting: 'auto', poolRegion: 'Tokyo-01', egress: us, host: HOST, current });
  assert.deepEqual([mislabeled.geo.country, mislabeled.geo.timezone, mislabeled.geo.source], ['US', 'America/Chicago', 'ip']);
  assert.deepEqual([alignGeo({ setting: 'auto', poolRegion: 'JP', host: HOST, current }).alignment, alignGeo({ setting: 'auto', poolRegion: 'JP', host: HOST, current }).geo.country], ['aligned', 'JP']);
  const splitPool = alignGeo({ setting: 'auto', poolRegion: 'JP', egress: egress({ ip: '192.0.2.4', country: 'CN' }, { ip: '198.51.100.7', country: 'US' }), host: HOST, current });
  assert.deepEqual([splitPool.alignment, splitPool.geo.country], ['aligned', 'US'], 'a label never decides against a measurement (#179)');
  assert.deepEqual([alignGeo({ setting: 'host', egress: us, host: HOST, current }).geo, alignGeo({ setting: 'host', host: HOST, current }).alignment], [HOST, 'host']);
  const explicit = alignGeo({ setting: 'DE', egress: us, host: HOST, current });
  assert.deepEqual([explicit.alignment, explicit.geo.country, explicit.geo.timezone], ['explicit', 'DE', 'Europe/Berlin']);
  const domestic = alignGeo({ setting: 'domestic', egress: egress({ ip: '192.0.2.4', country: 'CN' }, { ip: '198.51.100.7', country: 'US' }), host: HOST, current: geoForRegion('JP', 'node') });
  assert.deepEqual([domestic.alignment, domestic.geo.country], ['explicit', 'CN']);
  assert.deepEqual([alignGeo({ setting: 'international', egress: null, host: HOST, current }).alignment, alignGeo({ setting: 'auto', egress: null, host: HOST, current }).changed], ['unverified', false]);
});

test('launchIdentity: aligned once at launch and stored; a failed probe keeps the stored geo; host mode never probes', async () => {
  const root = temp('launch');
  try {
    const config = configAt(root, { network: { checkEgress: true }, profiles: { a: { geo: 'international' }, legacy: {} } });
    const jp = async (url: string) => url.includes('ipip') ? '当前 IP：203.0.113.5  来自于：日本 东京' : '{"ip":"203.0.113.5","country":"JP","timezone":"Asia/Tokyo"}';
    const first = await launchIdentity({ config, profile: 'a', engine: 'electron', engineChrome: '156.0.8078.96', read: jp, host: HOST, budgetMs: 500 });
    assert(first.identity.mode === 'persona');
    assert.deepEqual([first.alignment, first.identity.persona.geo.timezone, first.identity.persona.chromeFullVersion], ['explicit', 'Asia/Tokyo', '156.0.8078.96']);
    const dir = join(root, 'profiles', 'a');
    assert.equal(JSON.parse(readFileSync(personaFile(dir), 'utf8')).geo.timezone, 'Asia/Tokyo');
    const offline = await launchIdentity({ config, profile: 'a', engine: 'chrome', read: async () => { throw new Error('offline'); }, host: HOST, budgetMs: 200 });
    assert(offline.identity.mode === 'persona');
    assert.deepEqual([offline.alignment, offline.identity.persona.geo.timezone], ['unverified', 'Asia/Tokyo']);
    seedCookies(join(root, 'profiles', 'legacy'));
    let asked = 0;
    const host = await launchIdentity({ config, profile: 'legacy', engine: 'electron', read: async () => { asked++; return ''; }, host: HOST });
    assert.deepEqual([host.identity.mode, host.alignment, asked], ['host', 'host', 0]);
  } finally { removeDir(root); }
});

test('large legacy version jumps are visible without rewriting the saved version', async t => {
  const root = temp('migration');
  t.after(() => { identityLedger.clear(); removeDir(root); });
  const config = configAt(root, { profiles: { migrated: { engine: 'chrome' } } });
  const dir = join(root, 'profiles', 'migrated');
  seedCookies(join(dir, 'engine-chrome', 'Default'));
  const saved = loadOrCreatePersona('migrated', dir, { chromeVersion: '144.0.7559.109' });
  const engine = '158.0.8127.108';
  const result = await launchIdentity({ config, profile: 'migrated', engine: 'chrome', engineChrome: engine, host: HOST });
  assert.equal(result.identity.reason, 'legacy-persona');
  assert.deepEqual(identityLedger.versionJump('migrated'), { stored: saved.chromeFullVersion, engine });
  assert.equal(peekPersona('migrated', dir).chromeFullVersion, saved.chromeFullVersion);
});

test('the profiles listing is read only and reports what the appliers did', async t => {
  const { engineRegistry } = await import('../src/browser/engine/EngineProviderRegistry.js');
  const stable = t.mock.method(engineRegistry, 'stableMajor', () => undefined);
  const root = temp('report');
  identityLedger.clear();
  try {
    const config = configAt(root, { mode: 'desktop', profiles: { fresh: { geo: 'DE' }, stored: { geo: 'DE' }, legacy: {} } });
    seedCookies(join(root, 'profiles', 'legacy'));
    const storedDir = join(root, 'profiles', 'stored');
    loadOrCreatePersona('stored', storedDir, { region: 'JP' });
    const bytes = readFileSync(personaFile(storedDir));
    let tabs = new Map<string, number>();
    const drifts: unknown[] = [];
    const report = new ProfileReport(config, { counts: async () => tabs, route: () => undefined, sessionFetch: () => undefined, openContext: () => undefined, geoDrift: detail => drifts.push(detail) });
    const byName = async () => new Map((await report.list()).map(item => [item.name, item]));
    let listed = await byName();
    assert(readFileSync(personaFile(storedDir)).equals(bytes), 'persona.json bytes are unchanged (no geo re-alignment on list)');
    for (const name of ['fresh', 'legacy', 'stored']) assert.equal(existsSync(join(root, 'profiles', name, PERSONA_MODE_FILE)), false, `${name}: no decision written`);
    assert.equal(existsSync(personaFile(join(root, 'profiles', 'fresh'))), false, 'no persona created by listing');
    assert.deepEqual(listed.get('fresh')?.identity, { mode: 'persona', reason: 'not-launched', decision: 'fresh-profile', engine: 'auto', applied: false });
    assert.deepEqual([listed.get('legacy')?.identity.mode, listed.get('legacy')?.identity.reason, listed.get('legacy')?.identity.engine, listed.get('legacy')?.persona, listed.get('legacy')?.geoAlignment], ['host', 'not-launched', 'electron', undefined, 'host']);
    assert.equal(listed.get('stored')?.geoAlignment, 'drift', 'stored JP under geo DE: the next launch aligns it, the listing does not');
    assert.deepEqual([listed.get('fresh')?.geoAlignment, listed.get('fresh')?.persona?.timezone], ['explicit', 'Europe/Berlin'], 'a new persona is born in its configured country');

    tabs = new Map([['stored', 1]]);
    assert.equal((await byName()).get('stored')?.identity.reason, 'not-applied', 'a tab whose engine applied nothing');
    identityLedger.record({ profile: 'stored', engine: 'electron', mode: 'persona', reason: 'fresh-profile', engineChrome: '156.0.8078.96', appliedAt: '2026-12-10T08:00:00.000Z' });
    listed = await byName();
    assert.deepEqual(listed.get('stored')?.identity, { mode: 'persona', reason: 'fresh-profile', engine: 'electron', applied: true, lastAppliedAt: '2026-12-10T08:00:00.000Z', engineChrome: '156.0.8078.96' });
    stable.mock.mockImplementation(() => 159);
    assert.deepEqual((await byName()).get('stored')?.identity, { ...listed.get('stored')!.identity, engineFreshness: 'stale' });
    assert(readFileSync(personaFile(storedDir)).equals(bytes));
    assert.deepEqual(drifts, [{ profile: 'stored', persona: 'JP', egress: 'DE' }], 'a drift goes to the audit log once per change');
  } finally { identityLedger.clear(); removeDir(root); }
});

test('an explicit geo stays explicit; the probed route is compared beside it: match, mismatch, split, unknown (#53)', async () => {
  const root = temp('observed');
  identityLedger.clear();
  try {
    const intl = (country: string) => `{"ip":"198.51.100.${country.length}","country":"${country}","timezone":"UTC"}`;
    const echoes: Record<string, { domestic: string; international: string }> = {
      'us-us': { domestic: '当前 IP：198.51.100.2  来自于：美国 加利福尼亚', international: intl('US') },
      'us-jp': { domestic: '当前 IP：203.0.113.5  来自于：日本 东京', international: intl('JP') },
      'us-split': { domestic: '当前 IP：192.0.2.4  来自于：中国 上海', international: intl('US') },
      'us-none': { domestic: 'blocked', international: 'blocked' },
      'auto-jp': { domestic: '当前 IP：203.0.113.5  来自于：日本 东京', international: intl('JP') }
    };
    const profiles = { 'us-us': { geo: 'US' }, 'us-jp': { geo: 'US' }, 'us-split': { geo: 'US' }, 'us-none': { geo: 'us' }, 'auto-jp': { geo: 'auto' } };
    const asked: string[] = [];
    const fetchFor = (profile: string) => (async (url: string | URL | Request) => {
      asked.push(profile);
      const echo = echoes[profile] ?? { domestic: 'blocked', international: 'blocked' };
      return new Response(String(url).includes('ipip') ? echo.domestic : echo.international);
    }) as typeof fetch;
    const drifts: unknown[] = [];
    const listing = async (checkEgress: boolean) => {
      const config = configAt(root, { mode: 'desktop', network: { checkEgress }, profiles });
      const report = new ProfileReport(config, { counts: async () => new Map(), route: () => undefined, sessionFetch: fetchFor, openContext: () => undefined, geoDrift: detail => drifts.push(detail) });
      return new Map((await report.list()).map(item => [item.name, item]));
    };
    const offline = await listing(false);
    assert.deepEqual(asked, [], 'checking disabled: nothing is probed');
    for (const item of offline.values()) assert.equal('observedRoute' in item, false, `${item.name}: no observed route offline`);
    assert.equal(offline.get('us-jp')?.geoAlignment, 'explicit');

    const listed = await listing(true);
    const route = (name: string) => listed.get(name)?.observedRoute;
    for (const name of ['us-us', 'us-jp', 'us-split', 'us-none']) {
      assert.equal(listed.get(name)?.geoAlignment, 'explicit', `${name}: the selection itself is unchanged`);
      assert.equal(listed.get(name)?.persona?.timezone, 'America/Los_Angeles', `${name}: the persona stays in the configured country`);
    }
    assert.deepEqual([route('us-us')?.configured, route('us-us')?.status, route('us-us')?.observed], ['US', 'match', 'US']);
    assert.deepEqual([route('us-jp')?.status, route('us-jp')?.observed, route('us-jp')?.countries], ['mismatch', 'JP', { domestic: 'JP', international: 'JP' }]);
    assert.deepEqual([route('us-split')?.status, route('us-split')?.observed, route('us-split')?.countries], ['split', undefined, { domestic: 'CN', international: 'US' }]);
    assert.deepEqual([route('us-none')?.configured, route('us-none')?.status, route('us-none')?.observed], ['US', 'unknown', undefined], 'absent evidence is unknown, not a mismatch');
    assert.equal(route('auto-jp'), undefined, 'auto keeps its own alignment');
    // auto still compares the persona with the egress and records its drift (the next launch aligns it), as before.
    assert.equal(listed.get('auto-jp')?.geoAlignment, 'drift');
    assert.deepEqual(drifts.map(item => (item as { profile: string; egress: string })).map(({ profile, egress }) => [profile, egress]), [['auto-jp', 'JP']],
      'an explicit selection\'s observed disagreement is reported, not recorded as persona drift');
    assert.deepEqual([...new Set(asked)].sort(), [...Object.keys(profiles), 'default'].sort(), 'the probes checking already ran, no others');
    assert.equal(listed.get('default')?.observedRoute, undefined, 'a profile without an explicit country has nothing to compare');
  } finally { identityLedger.clear(); removeDir(root); }
});

test('host geo personas leave time zone and languages to the engine', () => {
  const persona = { ...peekPersona('h', join(tmpdir(), 'wm-identity-none')), geo: HOST };
  const cdp = personaCdpOverrides(persona);
  assert.deepEqual([cdp.timezoneId, cdp.locale, cdp.userAgentOverride.acceptLanguage], [undefined, undefined, undefined]);
  assert.match(buildPersonaInitScript(persona), /"languages":null/);
  const jp = peekPersona('j', join(tmpdir(), 'wm-identity-none'));
  const own = personaCdpOverrides(jp);
  assert.equal(own.userAgentOverride.acceptLanguage, jp.geo.languages.join(','));
  assert.doesNotMatch(own.userAgentOverride.acceptLanguage ?? '', /;q=/, 'Chromium adds the q-values itself');
});

test('init script: devicePixelRatio and matchMedia are defined on the window instance (the [Global] object)', () => {
  const persona = peekPersona('dpr', join(tmpdir(), 'wm-identity-none'));
  const dpr = persona.screen.dpr;
  const sandbox = vm.createContext({});
  // A window as Chromium builds it: attributes and operations are own properties of the global object, Window.prototype has none.
  vm.runInContext(`
    globalThis.window = globalThis;
    globalThis.Window = function Window() {};
    Object.defineProperty(globalThis, 'devicePixelRatio', { get: function () { return 1; }, set: function (v) { Object.defineProperty(globalThis, 'devicePixelRatio', { value: v, writable: true, configurable: true }); }, configurable: true, enumerable: true });
    globalThis.matchMedia = function matchMedia(query) {
      const always = /^\\(\\(min-width: 0px\\)\\)$/.test(query), never = /max-width: 0px/.test(query);
      return { media: query, matches: always || (!never && /resolution: 1dppx/.test(query)) };
    };`, sandbox);
  vm.runInContext(buildPersonaInitScript(persona), sandbox);
  const run = (code: string) => vm.runInContext(code, sandbox);
  assert.equal(run('devicePixelRatio'), dpr);
  assert.equal(run('window.devicePixelRatio'), dpr);
  assert.equal(run('Object.getOwnPropertyDescriptor(window, "devicePixelRatio").get.call(window)'), dpr, 'own accessor on the window instance');
  assert.equal(run('Object.prototype.hasOwnProperty.call(Window.prototype, "devicePixelRatio")'), false);
  assert.equal(run('Function.prototype.toString.call(Object.getOwnPropertyDescriptor(window, "devicePixelRatio").get)'), 'function get devicePixelRatio() { [native code] }');
  assert.equal(run(`matchMedia('(resolution: ${dpr}dppx)').matches`), true);
  assert.equal(run(`matchMedia('(min-resolution: ${dpr + 1}dppx)').matches`), false);
  assert.equal(run(`matchMedia('(-webkit-min-device-pixel-ratio: ${dpr})').matches`), true);
  assert.equal(run(`matchMedia('(resolution: 1dppx)').matches`), dpr === 1);
  run('window.devicePixelRatio = 3');
  assert.equal(run('devicePixelRatio'), 3, 'the [Replaceable] native setter is kept');
});

test('init script on a real Chromium page: the window instance reports the persona DPR without device emulation', async t => {
  const exe = findEngineExecutable('chrome') ?? findEngineExecutable('chromium');
  if (!exe) { t.skip('No Chrome/Chromium binary on test host'); return; }
  const persona = loadOrCreatePersona('dpr-live', temp('dpr'), { region: 'JP' });
  const browser = await chromium.launch({ executablePath: exe, headless: true });
  try {
    const page = await browser.newPage({ deviceScaleFactor: 1 });
    await page.addInitScript(buildPersonaInitScript(persona));
    await page.goto('data:text/html,<p>dpr</p>');
    const seen = await page.evaluate(`({ dpr: devicePixelRatio, own: Object.getOwnPropertyDescriptor(window, 'devicePixelRatio').get.call(window),
      query: matchMedia('(resolution: ' + devicePixelRatio + 'dppx)').matches, native: matchMedia('(resolution: 1dppx)').matches,
      text: Function.prototype.toString.call(matchMedia) })`) as { dpr: number; own: number; query: boolean; native: boolean; text: string };
    assert.deepEqual(seen, { dpr: persona.screen.dpr, own: persona.screen.dpr, query: true, native: persona.screen.dpr === 1, text: 'function matchMedia() { [native code] }' });
  } finally { await browser.close(); }
});

test('chrome/edge through ExternalEnginePool: the resolver persona, bound to the engine version, in page, cross-site iframe and worker', async t => {
  const engine = findEngineExecutable('edge') ? 'edge' as const : findEngineExecutable('chrome') ? 'chrome' as const : undefined;
  if (!engine) { t.skip('No Chrome or Edge on test host'); return; }
  const root = temp('engine');
  identityLedger.clear();
  const COLLECT = `async function collect() { return { ua: navigator.userAgent, platform: navigator.platform, cores: navigator.hardwareConcurrency, languages: [...navigator.languages],
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, dpr: typeof devicePixelRatio === 'number' ? devicePixelRatio : null, width: typeof screen === 'object' ? screen.width : null,
    uaPlatform: navigator.userAgentData ? (await navigator.userAgentData.getHighEntropyValues(['platform'])).platform : null }; }`;
  const frameSite = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<script>${COLLECT}; addEventListener('message', async () => parent.postMessage(await collect(), '*'));</script>`); });
  await new Promise<void>(done => frameSite.listen(0, '127.0.0.1', done));
  const site = createServer((req, res) => {
    if (req.url === '/worker.js') { res.setHeader('content-type', 'text/javascript'); res.end(`${COLLECT}; onmessage = async () => postMessage(await collect());`); return; }
    res.setHeader('content-type', 'text/html');
    res.end(`<script>${COLLECT}; const worker = new Worker('/worker.js');
      window.fromWorker = () => new Promise(r => { worker.onmessage = e => r(e.data); worker.postMessage(1); });
      window.fromFrame = () => new Promise(r => { addEventListener('message', e => r(e.data), { once: true }); document.querySelector('iframe').contentWindow.postMessage(1, '*'); });
    </script><iframe src="http://localhost:${(frameSite.address() as { port: number }).port}/"></iframe>`);
  });
  await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
  const pool = new ExternalEnginePool(configAt(root, { mode: 'desktop', browser: { userDataDir: root, headless: true }, profiles: { e: { engine, geo: 'JP' } } }), async () => 0);
  try {
    const page = await pool.openPage('e', engine, () => undefined);
    await page.goto(`http://127.0.0.1:${(site.address() as { port: number }).port}/`, { waitUntil: 'load' });
    const applied = identityLedger.latest('e');
    assert(applied?.engineChrome, 'the ledger records the engine and its version');
    assert.deepEqual([applied.mode, applied.engine, applied.reason], ['persona', engine, 'fresh-profile']);
    const persona = JSON.parse(readFileSync(personaFile(join(root, 'profiles', 'e')), 'utf8'));
    const seen = { top: await page.evaluate('collect()'), iframe: await page.evaluate('fromFrame()'), worker: await page.evaluate('fromWorker()') } as Record<string, Record<string, unknown>>;
    for (const [where, value] of Object.entries(seen)) {
      // Edge keeps its own User-Agent (#144); Chrome gets the persona's with the engine's major version.
      if (engine === 'edge') assert.match(String(value.ua), new RegExp(`Edg/${applied.engineChrome.split('.')[0]}\\.0\\.0\\.0$`), `${where} userAgent`);
      else assert.equal(value.ua, withChromeVersion(persona.userAgent, applied.engineChrome), `${where} userAgent`);
      assert.deepEqual([value.platform, value.cores, value.languages, value.tz, value.uaPlatform], [persona.platform, persona.hardwareConcurrency, persona.geo.languages, 'Asia/Tokyo', persona.os], where);
      if (where !== 'worker') assert.deepEqual([value.dpr, value.width], [persona.screen.dpr, persona.screen.width], `${where} DPR and screen`);
    }
  } finally {
    site.close();
    frameSite.close();
    await pool.closeAll();
    identityLedger.clear();
    // Edge's crashpad handler can hold a file for a moment after the browser exits.
    try { removeDir(root); } catch { /* left in the temp folder */ }
  }
});
