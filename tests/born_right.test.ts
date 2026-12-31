import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { birthOf } from '../src/browser/engine/birth.js';
import { atStart, launchIdentity } from '../src/browser/persona/identityLaunch.js';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { leavingPageScript } from '../src/browser/persona/leavingPage.js';
import { localeOf } from '../src/browser/persona/localeHolder.js';
import { geoForRegion, loadOrCreatePersona, personaFile, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import { applyPersonaCdpOverrides, buildEngineInitScript, personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { ZONE_TABLE, zoneTable } from '../src/browser/persona/zoneTable.js';
import { chromeLocale } from '../src/core/chromeLocale.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

// #513: an account made since is started with its time zone and its language. tests/born_right_e2e.ts asks real browsers.
const configAt = (root: string, profile = {}) => ({ settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: join(root, 'waymark'), headless: false }, profiles: { p: { geo: 'JP', ...profile } } }) as unknown as AppConfig;
async function launched(config: AppConfig): Promise<DevicePersona> {
  const { identity } = await launchIdentity({ config, profile: 'p', engine: 'chrome', engineChrome: '159.0.8154.113', host: geoForRegion('US', 'host') });
  return (identity as { persona: DevicePersona }).persona;
}
function scene(run: (root: string) => Promise<void> | void) {
  return async () => { const root = mkdtempSync(join(tmpdir(), 'wm-born-')); try { await run(root); } finally { removeDir(root); } };
}

/** What Chrome 159 said of itself when it was started with `--lang` and each locale of geoRegions.ts; `-`: it has no texts in that language. */
const SAID = `am: am-ET; ar: ar-AE ar-EG ar-TN; -: az-AZ bs-BA dv-MV dz-BT fo-FO hy-AM is-IS ka-GE kl-GL km-KH lo-LA mk-MK mn-MN my-MM ne-NP rw-RW si-LK so-SO sq-AL sr-ME tg-TJ ti-ER tk-TM to-TO uz-UZ;
  bg: bg-BG; bn: bn-BD; ca: ca-AD; cs: cs-CZ; da: da-DK; de: de-AT de-CH de-DE de-LI; el: el-CY el-GR; en-US: en-US en-AS en-GU en-LR en-MH en-MP en-PH en-UM en-VI;
  en-GB: en-GB en-AU en-CA en-FM en-IE en-IN en-KE en-NG en-NZ en-PW en-SG en-ZA; es-419: es-AR es-CL es-CO es-MX es-PR es-VE; es: es-ES es-GQ; et: et-EE; fa: fa-AF fa-IR; fi: fi-FI; fr: fr-CI fr-FR fr-LU fr-MA;
  he: he-IL; hr: hr-HR; hu: hu-HU; id: id-ID; it: it-IT it-SM; ja: ja-JP; ko: ko-KR; lt: lt-LT; lv: lv-LV; ms: ms-BN ms-MY; nb: nb-NO; nl: nl-BE nl-NL; pl: pl-PL; pt-PT: pt-AO pt-PT; pt-BR: pt-BR; ro: ro-MD ro-RO;
  ru: ru-BY ru-KZ ru-RU; sk: sk-SK; sl: sl-SI; sr: sr-RS; sv: sv-AX sv-SE; sw: sw-TZ; th: th-TH; tr: tr-TR; uk: uk-UA; vi: vi-VN; zh-CN: zh-CN; zh-TW: zh-HK zh-MO zh-TW`;

test('a place has the locale that Chrome has there', () => {
  for (const [, said, places] of SAID.matchAll(/([\w-]+): ([^;]+)/g)) for (const place of places.trim().split(/\s+/)) assert.equal(chromeLocale(place) ?? '-', said, place);
  // What people write into `languages`.
  assert.deepEqual(['zh', 'zh-Hant', 'en', 'pt', 'es', 'no', 'iw', 'nonsense!'].map(chromeLocale), ['zh-CN', 'zh-TW', 'en-US', 'pt-BR', 'es', 'nb', 'he', undefined]);
});

/** Finds a key in a table as ICU does (res_findTableItem in uresdata.cpp): by halves, so the keys have to be in order. */
function find(file: Buffer, table: number, key: string): number | undefined {
  const start = file.readUInt16LE(0), word = (n: number) => start + 4 * n, at = word(table & 0xfffffff), count = file.readUInt16LE(at);
  assert.equal(table >>> 28, 2, 'a table');
  const keyAt = (n: number) => { const from = start + file.readUInt16LE(at + 2 + 2 * n); return file.toString('latin1', from, file.indexOf(0, from)); };
  for (let low = 0, high = count; low < high;) {
    const middle = (low + high) >> 1, seen = keyAt(middle);
    if (seen === key) return file.readUInt32LE(at + 2 + 2 * count + (count % 2 ? 0 : 2) + 4 * middle);
    if (key < seen) high = middle; else low = middle + 1;
  }
  return undefined;
}

test('the table for ICU gives every time zone of Windows as the one of the account', () => {
  const file = zoneTable('America/Argentina/Buenos_Aires'), start = file.readUInt16LE(0), zones = find(file, file.readUInt32LE(start), 'mapTimezones')!;
  assert.deepEqual([start, file.toString('latin1', 12, 16), file[16], file.length % 4], [32, 'ResB', 1, 0]);
  for (const name of ['AUS Central Standard Time', 'China Standard Time', 'Eastern Standard Time', 'UTC', 'UTC-02', 'W. Europe Standard Time', 'Yukon Standard Time']) {
    const text = find(file, find(file, zones, name)!, '001')!, at = start + 4 * text;
    assert.equal(file.toString('utf16le', at + 4, at + 4 + 2 * file.readInt32LE(at)), 'America/Argentina/Buenos_Aires', name);
  }
  assert.equal(find(file, zones, 'Nowhere Standard Time'), undefined);
  // The header says how long the rest is, and ICU does not read past it.
  assert.equal(file.readUInt32LE(start + 4 * 4) * 4, file.length - start);
});

test('a new account is started with its place, an older one as before', scene(async root => {
  const config = configAt(root), fresh = await launched(config);
  assert.deepEqual([fresh.toldAtStart, fresh.geo.locale, fresh.geo.languages[0]], [true, 'ja', 'ja-JP']);
  assert.deepEqual(atStart(config, fresh), { languages: 'ja-JP,ja,en-US,en', locale: 'ja', zone: 'Asia/Tokyo', pointer: 'mouse' });
  // The person's own languages, one that Chrome has no texts in, and this computer's place.
  assert.deepEqual(atStart(configAt(root, { languages: ['zh-HK', 'en'] }), fresh), { languages: 'zh-HK,en', locale: 'zh-TW', zone: 'Asia/Tokyo', pointer: 'mouse' });
  assert.equal(atStart(config, { ...fresh, geo: geoForRegion('MN') }).locale, 'en-US', 'and not the language of this computer');
  assert.deepEqual(atStart(config, { ...fresh, geo: { ...fresh.geo, source: 'host' } }), { pointer: 'mouse' });

  const file = personaFile(identityDir(config, 'p')), { toldAtStart: _new, ...before } = JSON.parse(readFileSync(file, 'utf8')) as DevicePersona;
  assert.equal(before.geo.locale, 'ja-JP', 'the file has the place, not what is presented of it');
  writeFileSync(file, JSON.stringify(before));
  const known = await launched(config);
  assert.deepEqual([known.geo.locale, atStart(config, known)], ['ja-JP', { languages: 'ja-JP,ja,en-US,en' }]);
}));

test('without a window the browser is told the screen, in points of the panel', scene(async root => {
  const window = configAt(root), none = { ...window, browser: { ...window.browser, headless: true } } as AppConfig, fresh = await launched(window);
  const at = (width: number, height: number, dpr: number, more = {}) => atStart(none, { ...fresh, screen: { ...fresh.screen, width, height, availWidth: width, availHeight: height - 48, dpr }, ...more }).screen;
  assert.deepEqual([at(1707, 960, 1.5), at(1536, 864, 1.25), at(1920, 1080, 1)], ['{2560x1440 devicePixelRatio=1.5}', '{1920x1080 devicePixelRatio=1.25}', '{1920x1080 devicePixelRatio=1}']);
  assert.deepEqual([atStart(window, fresh).screen, at(1920, 1080, 1, { toldAtStart: undefined }), at(1920, 1080, 1, { byScript: true })], [undefined, undefined, undefined]);
  assert.deepEqual(birthOf(none, { screen: '{800x600}' }, 'win32'), { args: ['--screen-info={800x600}'], env: {} });
  // Then nothing lays another one over it, and an engine whose frames did not get the page's screen needs no script for them.
  const sent: string[] = [], itself: DevicePersona = { ...fresh, chromeMajor: '153', saysItself: ['screen'] };
  await applyPersonaCdpOverrides(async method => { sent.push(method); }, itself);
  assert.ok(!sent.includes('Emulation.setDeviceMetricsOverride') && sent.includes('Emulation.setHardwareConcurrencyOverride'), sent.join());
  assert.doesNotMatch(buildEngineInitScript(itself, 'iframe'), /availWidth/);
  assert.match(buildEngineInitScript({ ...itself, saysItself: [] }, 'iframe'), /availWidth/);
}));

test('an account has a mouse, or the touch screen of its phone, whatever this computer has', scene(async root => {
  const args = async (profile = {}) => { const config = configAt(root, profile); return birthOf(config, { pointer: atStart(config, await launched(config)).pointer }).args; };
  assert.deepEqual(await args(), ['--touch-events=disabled', '--blink-settings=maxTouchPoints=0,primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2']);
  assert.deepEqual(await args({ cookies: { anonymous: true }, device: { form: 'phone' } }), ['--touch-events=enabled', '--blink-settings=maxTouchPoints=5,primaryPointerType=2,availablePointerTypes=2,primaryHoverType=1,availableHoverTypes=1']);
}));

test('each system is told in the way its Chrome listens', scene(root => {
  const config = configAt(root), place = { locale: 'pt-BR', zone: 'America/Sao_Paulo' };
  assert.deepEqual(birthOf(config, {}, 'win32'), { args: [], env: {} });
  const windows = birthOf(config, place, 'win32'), folder = windows.env.ICU_TIMEZONE_FILES_DIR;
  assert.deepEqual([windows.args, Object.keys(windows.env), folder], [['--lang=pt-BR'], ['ICU_TIMEZONE_FILES_DIR'], join(root, 'zones', 'America_Sao_Paulo')]);
  assert.ok(readFileSync(join(folder, ZONE_TABLE)).equals(zoneTable('America/Sao_Paulo')));
  assert.deepEqual(birthOf(config, place, 'linux').env, { LANGUAGE: 'pt_BR', TZ: 'America/Sao_Paulo' });
  assert.deepEqual(birthOf(config, place, 'darwin').env, { TZ: 'America/Sao_Paulo' });
  // A folder that cannot be written leaves the browser as it is, and the overrides in place.
  writeFileSync(join(root, 'file'), '');
  assert.deepEqual(birthOf({ ...config, settingsFile: join(root, 'file', 'settings.json') }, place, 'win32').env, {});
  assert.ok(!existsSync(join(root, 'file', 'zones')));
}));

test('what the browser says by itself is not said over it, but for the zone, which a new process hears late', scene(async root => {
  const persona = await launched(configAt(root)), itself: DevicePersona = { ...persona, saysItself: ['zone', 'locale'] };
  assert.deepEqual([personaCdpOverrides(persona).locale, localeOf(persona)], ['ja', 'ja'], 'a browser that did not listen gets everything');
  assert.deepEqual([personaCdpOverrides(itself).timezoneId, personaCdpOverrides(itself).locale, localeOf(itself)], ['Asia/Tokyo', undefined, undefined]);
  const said = (script: string) => Object.keys(JSON.parse(script.slice(script.lastIndexOf(')(') + 2, -2)));
  assert.deepEqual([said(leavingPageScript(persona)), said(leavingPageScript(itself))], [['zone', 'locale', 'cores', 'screen'], ['cores', 'screen']]);
  assert.deepEqual(said(leavingPageScript({ ...persona, saysItself: ['zone', 'locale', 'screen'] })), ['cores'], 'a browser without a window keeps the screen it was born with');
}));
