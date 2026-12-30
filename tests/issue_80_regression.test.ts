import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GEO_REGION_CODES, REGION_GEO_TABLE } from '../src/core/geoRegions.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import { alignGeo, hostGeo, parseDomesticEcho, parseGeoEcho, probeEgressGeo } from '../src/browser/network/egressGeo.js';
import { geoForCountry, geoForRegion, peekPersona } from '../src/browser/persona/PersonaCatalog.js';
import { personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { assertValidPersona } from '../src/browser/persona/PersonaValidator.js';
import { checkGeo, identitySettings, ProfileConfigError, profileSettings } from '../src/profiles.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const HOST = hostGeo('en-US', 'America/New_York');
const echo = (domestic: string, international: Record<string, string>) => async (url: string) => url.includes('ipip') ? domestic : JSON.stringify(international);

test('#80: every assigned ISO 3166-1 alpha-2 code is a geo with a valid time zone and languages; other codes are refused', () => {
  assert.equal(GEO_REGION_CODES.length, 249, 'ISO 3166-1 assigns 249 codes');
  for (const code of GEO_REGION_CODES) {
    assert.equal(checkGeo(code.toLowerCase(), 'geo'), code);
    const geo = geoForRegion(code, 'node');
    assert.equal(geo.country, code);
    assert.doesNotThrow(() => new Intl.DateTimeFormat('en', { timeZone: geo.timezone }), `${code}: ${geo.timezone}`);
    assert.deepEqual(Intl.getCanonicalLocales(geo.languages), geo.languages, `${code}: ${geo.languages}`);
    assert.equal(geo.languages[0], geo.locale);
    assert.equal(geo.acceptLanguage.split(',').map(item => item.split(';')[0]).join(), geo.languages.join());
    assert.doesNotThrow(() => assertValidPersona({ ...peekPersona('iso', join(tmpdir(), 'wm-80-none')), geo }), code);
  }
  for (const code of ['ZZ', 'XX', 'XK', 'UK', 'EU', 'RUS', '', 'R']) assert.throws(() => checkGeo(code, 'profiles.a.geo'), ProfileConfigError, code);
});

test('#80: profiles in countries outside the first twelve start with that country\'s time zone and languages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-80-'));
  try {
    const expected = { ru: ['Europe/Moscow', 'ru-RU'], in: ['Asia/Kolkata', 'en-IN'], ar: ['America/Argentina/Buenos_Aires', 'es-AR'], br: ['America/Sao_Paulo', 'pt-BR'],
      id: ['Asia/Jakarta', 'id-ID'], th: ['Asia/Bangkok', 'th-TH'], nl: ['Europe/Amsterdam', 'nl-NL'], tr: ['Europe/Istanbul', 'tr-TR'], pt: ['Europe/Lisbon', 'pt-PT'], no: ['Europe/Oslo', 'nb-NO'] };
    const config = { browser: { userDataDir: root }, network: { checkEgress: false }, profiles: Object.fromEntries(Object.keys(expected).map(name => [name, { geo: name.toUpperCase() }])) } as unknown as AppConfig;
    profileSettings(config);
    for (const [name, [timezone, locale]] of Object.entries(expected)) {
      assert.equal(identitySettings(config, name).geo, name.toUpperCase());
      const { identity, alignment } = await launchIdentity({ config, profile: name, engine: 'chrome', host: HOST });
      assert(identity.mode === 'persona');
      assert.deepEqual([identity.persona.geo.timezone, identity.persona.geo.locale, alignment], [timezone, locale, 'explicit']);
    }
    assert.throws(() => profileSettings({ profiles: { bad: { geo: 'ZZ' } } } as unknown as AppConfig), /profiles\.bad\.geo: expected auto, host, domestic, international or an ISO 3166-1/);
  } finally { removeDir(root); }
});

test('#80: an exit in any country gets its languages, and the zone the echo names beats the country\'s main zone', () => {
  assert.deepEqual([geoForCountry('RU', 'Asia/Vladivostok', 'ip')?.timezone, geoForCountry('RU', 'Asia/Vladivostok', 'ip')?.locale], ['Asia/Vladivostok', 'ru-RU']);
  assert.equal(geoForCountry('BR', undefined, 'ip')?.timezone, 'America/Sao_Paulo');
  assert.deepEqual([geoForCountry('XK', 'Europe/Belgrade', 'ip')?.timezone, geoForCountry('XK', 'Europe/Belgrade', 'ip')?.locale], ['Europe/Belgrade', 'en-US'], 'a code outside ISO keeps the echoed zone');
  assert.deepEqual(parseDomesticEcho('当前 IP：203.0.113.9  来自于：俄罗斯 莫斯科'), { ip: '203.0.113.9', country: 'RU' });
  assert.deepEqual(parseDomesticEcho('当前 IP：203.0.113.9  来自于：中国 香港'), { ip: '203.0.113.9', country: 'HK' });
  assert.equal(REGION_GEO_TABLE.SG.acceptLanguage, 'en-SG,en;q=0.9,zh-CN;q=0.7', 'personas of the first twelve countries keep what sites already saw');
});

test('#80: one dual-stack line is one exit; different countries or different addresses of one family still mismatch', async () => {
  const probe = async (domestic: string, international: Record<string, string>) => await probeEgressGeo(echo(domestic, international), 500);
  const cn = await probe('当前 IP：2001:db8:1::1  来自于：中国 上海 上海  移动', { ip: '203.0.113.241', country: 'CN', timezone: 'Asia/Shanghai' });
  assert.deepEqual([cn.mismatch, cn.dualStack], [false, true]);
  assert.deepEqual([alignGeo({ setting: 'auto', egress: cn, host: HOST, current: HOST }).alignment], ['aligned']);
  const abroad = await probe('当前 IP：2001:db8:1::1  来自于：中国 上海', { ip: '198.51.100.7', country: 'US', timezone: 'America/Los_Angeles' });
  assert.deepEqual([abroad.mismatch, abroad.dualStack], [true, true]);
  const unnamed = await probe('当前 IP：2001:db8:1::1', { ip: '203.0.113.241', country: 'CN' });
  assert.equal(unnamed.mismatch, null, 'two families and one unknown country: not known, so not claimed');
  const sameFamily = await probe('当前 IP：192.0.2.4  来自于：中国 上海', { ip: '192.0.2.5', country: 'CN' });
  assert.deepEqual([sameFamily.mismatch, sameFamily.dualStack], [true, undefined]);
});

const metres = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) =>
  Math.hypot((a.latitude - b.latitude) * 111_320, (a.longitude - b.longitude) * 111_320 * Math.cos(a.latitude * Math.PI / 180));

test('#80: the persona stands near the echoed city: a stable point of its own per profile and per installation', async () => {
  assert.deepEqual(parseGeoEcho('{"ip":"203.0.113.5","country":"JP","loc":"34.6937,135.5022","timezone":"Asia/Tokyo"}')?.coords, { latitude: 34.6937, longitude: 135.5022 });
  assert.deepEqual(parseGeoEcho('{"ip":"203.0.113.5","country_code":"JP","latitude":34.6937,"longitude":135.5022}')?.coords, { latitude: 34.6937, longitude: 135.5022 });
  for (const bad of ['"loc":"x,1"', '"loc":","', '"latitude":91,"longitude":0', '"latitude":"1"']) assert.equal(parseGeoEcho(`{"ip":"203.0.113.5",${bad}}`)?.coords, undefined, bad);
  const osaka = { latitude: 34.6937, longitude: 135.5022 };
  const roots = [mkdtempSync(join(tmpdir(), 'wm-80-a-')), mkdtempSync(join(tmpdir(), 'wm-80-b-'))];
  try {
    const place = async (root: string, profile: string, read = echo('', { ip: '203.0.113.5', country: 'JP', timezone: 'Asia/Tokyo', loc: '34.6937,135.5022' })) => {
      const config = { browser: { userDataDir: root }, network: { checkEgress: true }, profiles: { a: {}, b: {}, de: { geo: 'DE' }, no: { geo: 'NO' } } } as unknown as AppConfig;
      const { identity } = await launchIdentity({ config, profile, engine: 'chrome', host: HOST, read, budgetMs: 500 });
      assert(identity.mode === 'persona');
      return personaCdpOverrides(identity.persona).geolocationOverride as { latitude: number; longitude: number; accuracy: number };
    };
    const [a, b, elsewhere] = [await place(roots[0], 'a'), await place(roots[0], 'b'), await place(roots[1], 'a')];
    for (const point of [a, b, elsewhere]) assert(metres(osaka, point) >= 149 && metres(osaka, point) <= 551, `${metres(osaka, point)} m`);
    assert.equal(new Set([a, b, elsewhere].map(point => `${point.latitude},${point.longitude}`)).size, 3);
    assert.deepEqual(await place(roots[0], 'a'), a, 'the same point at the next start');
    assert.deepEqual(await place(roots[0], 'a', async () => { throw new Error('offline'); }), a, 'an unanswered probe moves nothing');
    assert(metres({ latitude: 52.52, longitude: 13.405 }, await place(roots[0], 'de')) <= 551);
    assert.deepEqual(await place(roots[0], 'no'), {}, 'a country without a known point is "position unavailable", never this machine\'s place');
  } finally { for (const root of roots) removeDir(root); }
});

const chromium = findEngineExecutable('chromium', 'auto');
test('#80: a real browser presents the country\'s zone, languages and position', { skip: chromium ? false : 'No Chromium on this host' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-80-live-'));
  let accept = '';
  const server = createServer((req, res) => { accept = String(req.headers['accept-language']); res.end('<title>geo</title>'); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const config = { settingsFile: join(root, 'settings.json'), browser: { userDataDir: root, executablePath: 'auto', headless: true }, network: { checkEgress: false }, profiles: { no: { geo: 'NO', proxy: 'direct' }, jp: { geo: 'JP', proxy: 'direct' } } } as unknown as AppConfig;
  const seen = async (profile: string) => {
    const started = await launchStealthChromium({ config, profile, engine: 'chromium', userDir: join(root, 'profiles', profile, 'engine-chromium'), managedProxyPort: async () => 0 });
    try {
      const page = await started.context.newPage();
      await page.goto(origin);
      await started.context.grantPermissions(['geolocation'], { origin });
      return await page.evaluate(() => new Promise<Record<string, unknown>>(resolve => {
        const base = { zone: Intl.DateTimeFormat().resolvedOptions().timeZone, languages: navigator.languages };
        navigator.geolocation.getCurrentPosition(p => resolve({ ...base, at: { latitude: p.coords.latitude, longitude: p.coords.longitude } }), e => resolve({ ...base, error: e.code }), { timeout: 5000 });
      }));
    } finally { await started.close(); }
  };
  try {
    const no = await seen('no');
    assert.deepEqual([no.zone, no.languages, no.error], ['Europe/Oslo', ['nb-NO', 'nb', 'no', 'nn', 'en-US', 'en'], 2], 'POSITION_UNAVAILABLE');
    assert.equal(accept, 'nb-NO,nb;q=0.9,no;q=0.8,nn;q=0.7,en-US;q=0.6,en;q=0.5');
    const jp = await seen('jp');
    assert.equal(jp.zone, 'Asia/Tokyo');
    assert(metres({ latitude: 35.6762, longitude: 139.6503 }, jp.at as { latitude: number; longitude: number }) <= 551);
  } finally { server.close(); removeDir(root); }
});
