import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { launchStealthChromium } from '../src/browser/engine/stealthChromium.js';
import { browserOwnedSwitches } from '../src/browser/engine/targetOwners.js';
import type { EnvMeasurement } from '../src/browser/persona/coherenceChecks.js';
import { hostUserAgentOverride, type UserAgentOverride } from '../src/browser/persona/engineUa.js';
import { identityLedger } from '../src/browser/persona/identityLedger.js';
import { loadOrCreatePersona } from '../src/browser/persona/PersonaCatalog.js';
import { personaCdpOverrides } from '../src/browser/persona/PersonaInjector.js';
import { HIGH_ENTROPY_HINTS, startProbeFixture, type FixtureRequestLog, type ProbeFixtureHandle } from '../src/browser/persona/probeFixture.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = (name: string) => mkdtempSync(join(tmpdir(), `wm-144n-${name}-`));
const drop = (root: string) => { try { removeDir(root); } catch { /* a helper of the closed browser can hold a file */ } };
const SURFACES = ['page', 'frame', 'dedicated', 'shared', 'service'] as const;
type Surface = typeof SURFACES[number];
type Hints = Record<string, unknown>;
interface Look { env: Record<Surface, EnvMeasurement>; hints: Record<Surface, Hints>; requests: FixtureRequestLog[] }

interface Brand { brand: string; version: string }
const PRODUCT = /^(Google Chrome|HeadlessChrome|Microsoft Edge)$/;
/** Chrome orders its list by how many brands there are, so an unbranded build (Chrome for Testing) has another order than the product. */
function sameBrands(native: Brand[], shown: Brand[] | undefined): boolean {
  if (native.some(item => PRODUCT.test(item.brand))) return JSON.stringify(native) === JSON.stringify(shown);
  const others = (list: Brand[] = []) => list.filter(item => !PRODUCT.test(item.brand)).map(item => `${item.brand} ${item.version}`).sort();
  return JSON.stringify(others(native)) === JSON.stringify(others(shown)) && shown?.length === native.length + 1;
}
/** Names this persona's machine: only its form is compared with this machine's Chrome. The version of the system is the computer's own (#316). */
const FORM_ONLY = new Set(['architecture']);

async function measure(page: Page, fixture: ProbeFixtureHandle): Promise<Look> {
  await page.goto(fixture.mainUrl, { waitUntil: 'load' });
  // The first answer asks for the client hints (Accept-CH); from the second request on Chrome sends them.
  await page.goto(`${fixture.mainUrl}?again`, { waitUntil: 'load' });
  const env = await page.evaluate(`(async () => {
    const h = window.probeHarness, page = await h.collectMain();
    const [frame, dedicated, shared, service] = await Promise.all([h.collectFrame(), h.collectWorker(), h.collectSharedWorker(), h.collectService()]);
    return { page, frame, dedicated, shared, service };
  })()`) as Look['env'];
  const hints = Object.fromEntries(SURFACES.map(name => [name, env[name].uaData?.highEntropy as Hints])) as Look['hints'];
  return { env, hints, requests: fixture.requests };
}

const nonEmpty = (value: unknown) => Array.isArray(value) || typeof value === 'string' ? value.length > 0 : value !== undefined && value !== null;
const chNames = (request: FixtureRequestLog) => Object.keys(request.headers ?? {}).filter(name => name.startsWith('sec-ch-')).sort();
/** Node keeps the headers in the order they came. */
const languageLast = (request: FixtureRequestLog) => { const names = Object.keys(request.headers ?? {}); return names.indexOf('accept-language') > names.indexOf('accept-encoding'); };
const kind = (request: FixtureRequestLog) => request.serviceRegistration ? 'service worker script' : `${request.server} ${request.path.split('?')[0]}${request.path.endsWith('?again') ? ' again' : ''}`;

test('#144: the client hints of a persona have every field of this Chrome, with native values', async t => {
  const engine = findEngineExecutable('chrome') ? 'chrome' as const : findEngineExecutable('chromium', process.env.WAYMARK_CHROME) ? 'chromium' as const : undefined;
  if (!engine) { t.skip('No Chrome on this host'); return; }
  const executablePath = findEngineExecutable(engine, process.env.WAYMARK_CHROME)!, root = temp('table');
  identityLedger.clear();
  const config = { mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: root, headless: true, executablePath: process.env.WAYMARK_CHROME }, profiles: { p: { engine, geo: 'JP' } } } as unknown as AppConfig;
  const pool = new ExternalEnginePool(config, async () => 0), nativeFixture = await startProbeFixture(), personaFixture = await startProbeFixture();
  const native = await chromium.launchPersistentContext(join(root, 'native'), { executablePath, headless: true, viewport: null, args: ['--remote-debugging-port=0', ...(process.platform === 'linux' ? ['--no-sandbox'] : [])] });
  try {
    // The next field Chrome adds shows up here first: its DevTools protocol names every field the override takes.
    const cdp = await native.newCDPSession(native.pages()[0]!);
    const { product } = await cdp.send('Browser.getVersion');
    const [own, shown] = await Promise.all([
      measure(native.pages()[0]!, nativeFixture),
      pool.openPage('p', engine, () => undefined).then(page => measure(page, personaFixture))
    ]);
    const sent = (personaCdpOverrides(loadOrCreatePersona('q', join(root, 'q'))).userAgentOverride as UserAgentOverride).userAgentMetadata;
    const known = new Set<string>(HIGH_ENTROPY_HINTS);
    assert.deepEqual(Object.keys(own.hints.page).filter(key => !known.has(key)), [], `${product}: hints this test does not know`);

    const wrong: string[] = [];
    for (const surface of SURFACES) for (const key of Object.keys(own.hints.page)) {
      const theirs = own.hints[surface][key], ours = shown.hints[surface]?.[key];
      const same = key === 'brands' || key === 'fullVersionList' ? sameBrands(theirs as Brand[], ours as Brand[])
        : FORM_ONLY.has(key) ? nonEmpty(theirs) === nonEmpty(ours) : JSON.stringify(theirs) === JSON.stringify(ours);
      if (!same) wrong.push(`${surface} ${key}: Chrome ${JSON.stringify(theirs)}, persona ${JSON.stringify(ours)}`);
      if (JSON.stringify(ours) !== JSON.stringify(shown.hints.page[key])) wrong.push(`${surface} ${key} differs from the page: ${JSON.stringify(ours)}`);
    }
    for (const surface of SURFACES) for (const key of ['ua', 'platform', 'hardwareConcurrency', 'languages', 'timezone'] as const) {
      if (JSON.stringify(shown.env[surface][key]) !== JSON.stringify(shown.env.page[key])) wrong.push(`${surface} ${key}: ${JSON.stringify(shown.env[surface][key])}, page ${JSON.stringify(shown.env.page[key])}`);
    }
    const headersOf = (look: Look) => new Map(look.requests.filter(item => item.path !== '/favicon.ico').map(item => [kind(item), item]));
    const theirs = headersOf(own), ours = headersOf(shown), language = String(ours.get('main /')?.acceptLanguage);
    assert.match(language, /^ja/);
    for (const [name, request] of theirs) {
      const other = ours.get(name);
      if (!other) { wrong.push(`${name}: not requested under the persona`); continue; }
      if (JSON.stringify(chNames(request)) !== JSON.stringify(chNames(other))) wrong.push(`${name} headers: Chrome ${chNames(request)}, persona ${chNames(other)}`);
      for (const header of ['sec-ch-ua-form-factors', 'sec-ch-ua-mobile', 'sec-ch-ua-model', 'sec-ch-ua-bitness', 'sec-ch-ua-wow64', 'sec-ch-ua-platform']) {
        if (request.headers?.[header] !== other.headers?.[header]) wrong.push(`${name} ${header}: Chrome ${String(request.headers?.[header])}, persona ${String(other.headers?.[header])}`);
      }
      // A site sees the order without any script. The User-Agent of a worker's own script comes early without a window: there an override has to name the browser. With one: worker_headers_e2e.ts.
      if (languageLast(request) !== languageLast(other)) wrong.push(`${name}: Accept-Language comes ${languageLast(other) ? 'after' : 'before'} Accept-Encoding, in Chrome it does not`);
      if (other.acceptLanguage !== language) wrong.push(`${name} Accept-Language ${other.acceptLanguage}, page ${language}`);
      if (other.userAgent !== shown.env.page.ua) wrong.push(`${name} User-Agent ${other.userAgent}`);
    }
    assert.deepEqual(wrong, [], product);
    assert.deepEqual(own.hints.page.formFactors, ['Desktop']);
    assert.equal(theirs.get('main / again')?.headers?.['sec-ch-ua-form-factors'], '"Desktop"', 'the fixture did get the hints it asked for');
    assert.deepEqual([...known].filter(key => !['brands', 'mobile', 'uaFullVersion', 'platform'].includes(key) && !Object.hasOwn(sent, key)), [], 'fields left out of the override');
  } finally {
    await native.close(); await pool.closeAll(); await nativeFixture.close(); await personaFixture.close(); identityLedger.clear(); drop(root);
  }
});

test('#144: the override takes every field the DevTools protocol of this Chrome has', async t => {
  const executablePath = findEngineExecutable('chrome') ?? findEngineExecutable('chromium', process.env.WAYMARK_CHROME);
  if (!executablePath) { t.skip('No Chrome on this host'); return; }
  const root = temp('protocol'), port = 20_000 + Math.floor(Math.random() * 20_000);
  const context = await chromium.launchPersistentContext(root, { executablePath, headless: true, args: [`--remote-debugging-port=${port}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])] });
  try {
    const { domains } = await (await fetch(`http://127.0.0.1:${port}/json/protocol`)).json() as { domains: Array<{ domain: string; types?: Array<{ id: string; properties?: Array<{ name: string }> }> }> };
    const fields = domains.find(item => item.domain === 'Emulation')!.types!.find(item => item.id === 'UserAgentMetadata')!.properties!.map(item => item.name).sort();
    const persona = (personaCdpOverrides(loadOrCreatePersona('q', join(root, 'q'))).userAgentOverride as UserAgentOverride).userAgentMetadata;
    const host = hostUserAgentOverride('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.112 Electron/45.3.0 Safari/537.36')!.userAgentMetadata;
    assert.deepEqual(Object.keys(persona).sort(), fields, 'Chrome has a client hint Waymark does not set, or lost one');
    assert.deepEqual(Object.keys(host).sort(), fields);
  } finally { await context.close(); drop(root); }
});

test('#144: what no DevTools session owns is a start option of the browser', () => {
  assert.deepEqual(browserOwnedSwitches({}), []);
  assert.deepEqual(browserOwnedSwitches({ userAgent: 'UA', languages: 'ja-JP,ja' }), ['--user-agent=UA', '--accept-lang=ja-JP,ja']);
});

test('#144: a profile that leaves from another country starts with its languages, before a site is opened', async t => {
  if (!findEngineExecutable('chrome')) { t.skip('No Chrome on this host'); return; }
  const root = temp('place'), fixture = await startProbeFixture();
  identityLedger.clear();
  const config = { mode: 'desktop', settingsFile: join(root, 'settings.json'), network: { checkEgress: true }, browser: { userDataDir: root, headless: true }, profiles: { p: { engine: 'chrome' } } } as unknown as AppConfig;
  let starts = 0;
  const launchGate = { run: async <T>(boot: () => Promise<T>) => { starts++; return await boot(); } } as never;
  const open = async () => {
    starts = 0;
    fixture.requests.length = 0;
    const started = await launchStealthChromium({
      config, profile: 'p', engine: 'chrome', userDir: join(root, 'profiles', 'p', 'engine-chrome'), managedProxyPort: async () => 0, launchGate,
      readEcho: async () => JSON.stringify({ ip: '203.0.113.7', country: 'FR', timezone: 'Europe/Paris' })
    });
    try {
      const page = await started.context.newPage();
      await page.goto(fixture.mainUrl);
      await page.evaluate(`(async () => {
        const registration = await navigator.serviceWorker.register('/probe-service.js', { scope: '/probe-temp/' });
        await registration.update().catch(() => undefined);
        await registration.unregister();
      })()`);
      const scripts = fixture.requests.filter(item => item.serviceRegistration);
      assert.ok(scripts.length >= 2, 'the script is asked for at registration and at the update');
      assert.match(String(fixture.requests[0]!.acceptLanguage), /^fr-FR,fr/);
      for (const item of scripts) assert.deepEqual([item.acceptLanguage, item.userAgent], [fixture.requests[0]!.acceptLanguage, fixture.requests[0]!.userAgent]);
      return starts;
    } finally { await started.close(); }
  };
  try {
    assert.equal(await open(), 2, 'the place was not known yet');
    assert.equal(await open(), 1, 'the stored place is right, so the browser starts once');
  } finally { await fixture.close(); identityLedger.clear(); drop(root); }
});
