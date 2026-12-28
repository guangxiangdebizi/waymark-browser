import { randomBytes } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { LiveProbeReport, ProbeCheck } from '../../core/personaSpec.js';
import { checkProfile, deviceSettingsOf, usesProxy } from '../../profiles.js';
import { prepareIdentityMode } from './IdentityResolver.js';
import { phoneChecks } from './phoneChecks.js';
import type { PhoneLayout } from '../../core/phoneLayout.js';
import type { AppConfig } from '../../types.js';
import { coherenceChecks, type EnvMeasurement, type NativesMeasurement, type PhoneMeasurement } from './coherenceChecks.js';
import { startProbeFixture, type ProbeFixtureHandle, type ProbeFixtureOptions } from './probeFixture.js';

const OUT_OF_SCOPE_NOT_VERIFIED: ReadonlyArray<{ id: string; reason: string }> = [
  { id: 'navigation_continuity', reason: 'Checks sample loaded pages only. A page that leaves for another site may show the machine to a script timer for some 15 ms before its last events; those events and pages out of the back/forward cache are covered by tests, not here.' },
  { id: 'popup_first_request', reason: 'The probe does not observe the first request of a new pop-up. In open-source Chromium its sec-ch-ua lacks the Google Chrome brand; Chrome and Edge send their own.' },
  { id: 'tls_ja3_ja4', reason: 'Out of scope for offline loopback HTTP probe: requires external TLS echo server' },
  { id: 'http2_fingerprint', reason: 'Out of scope for offline loopback HTTP/1.1 probe: requires external HTTP/2 server' },
  { id: 'ip_reputation', reason: 'Out of scope for offline loopback probe: requires external IP intelligence service' }
];

interface RawProbeData {
  main: EnvMeasurement;
  worker: EnvMeasurement;
  sharedWorker: EnvMeasurement;
  serviceWorker: EnvMeasurement;
  natives: NativesMeasurement;
  frame: EnvMeasurement;
  canvas: { first: string; second: string; equal: boolean; length: number };
  rect: {
    bounding: { x: number; y: number; width: number; height: number };
    firstClient: { x: number; y: number; width: number; height: number } | null;
    clientCount: number;
  };
  wmGlobals: { window: string[]; windowSymbols: string[]; functionToString: string[]; navigatorPrototype: string[] };
  stackProbe: { supported: boolean; hits: number };
  webrtc?: { supported: boolean; candidates: string[] };
  phone?: PhoneMeasurement;
}

export interface PageProbeInput {
  layout?: PhoneLayout;
  /** The profile shows this computer (persona off), so only its layout is a phone's. */
  layoutOnly?: boolean;
  page: Page;
  fixture: ProbeFixtureHandle;
  profile: string;
  engine: string;
  isProxied: boolean;
  /** Normal Waymark snapshot / isolated-world evaluation run during the Error.prepareStackTrace check. */
  triggerSnapshot?: () => Promise<unknown>;
  /** Optional second page belonging to a different profile for cookie/localStorage isolation check. */
  comparePage?: Page;
  /** Optional hook executed on the fixture page right before measurement collection (for regression tests). */
  beforeCollect?: (page: Page) => Promise<void>;
}

export interface LiveProbeRuntimePort {
  config: AppConfig;
  openTab(url: string, profile: string): Promise<{ id: number }>;
  closeTab(id: number): Promise<unknown>;
  livePage(id: number): Page;
  engineOf(page: Page): string;
  snapshot(id: number): Promise<unknown>;
  screenshot?(id: number): Promise<unknown>;
}

export interface LiveProbeOptions {
  profile?: string;
  compareProfile?: string;
  fixtureOptions?: ProbeFixtureOptions;
  beforeCollect?: (page: Page) => Promise<void>;
}

function isRfc1918OrLinkLocal(ip: string): boolean {
  const parts = ip.split('.').map(n => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

function extractIpv4Addresses(candidates: string[]): string[] {
  const ips = new Set<string>();
  const re = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/g;
  for (const line of candidates) {
    for (const match of line.matchAll(re)) {
      const ip = match[1];
      if (ip !== '0.0.0.0' && !ip.startsWith('127.')) ips.add(ip);
    }
  }
  return [...ips];
}

function checkWebdriver(main: EnvMeasurement): ProbeCheck {
  const ok = main.webdriver === false || main.webdriver === undefined;
  return {
    id: 'webdriver',
    status: ok ? 'pass' : 'fail',
    detail: ok ? `navigator.webdriver is ${String(main.webdriver)}` : 'navigator.webdriver is true (automation leak)',
    actual: main.webdriver,
    expected: false
  };
}

function compareParity(id: string, label: string, main: EnvMeasurement, other: EnvMeasurement, allowNotVerified: boolean): ProbeCheck {
  if (!other || other.unavailable || other.error) {
    const reason = other?.error ?? `${label} unavailable`;
    return { id, status: allowNotVerified ? 'not_verified' : 'fail', detail: `${label}: ${reason}` };
  }
  if (allowNotVerified && other.crossOrigin === false) {
    return { id, status: 'not_verified', detail: `${label} did not isolate as cross-origin/OOPIF` };
  }
  const fields: Array<[string, unknown, unknown]> = [
    ['ua', main.ua, other.ua],
    ['platform', main.platform, other.platform],
    ['hardwareConcurrency', main.hardwareConcurrency, other.hardwareConcurrency],
    ['deviceMemory', main.deviceMemory, other.deviceMemory],
    ['uaData', main.uaData?.highEntropy, other.uaData?.highEntropy],
    ['languages', main.languages, other.languages],
    ['timezone', main.timezone, other.timezone]
  ];
  // A GPU process that is starting or restarting answers one context and not the next: only two answers can disagree.
  if (main.webgl && other.webgl) fields.push(['webgl', main.webgl, other.webgl]);
  if (main.webgpu && other.webgpu) fields.push(['webgpu', main.webgpu, other.webgpu]);
  // A worker has no screen; a frame shows the page's.
  if (other.screen) {
    fields.push(['screen', main.screen, other.screen], ['dpr', main.dpr, other.dpr], ['dprMatches', true, other.matchMedia?.dprMatches],
      ['maxTouchPoints', main.maxTouchPoints, other.maxTouchPoints], ['media', main.media, other.media], ['orientation', main.orientation, other.orientation]);
  }
  const diffs: Record<string, { main: unknown; other: unknown }> = {};
  for (const [key, mVal, oVal] of fields) {
    if (JSON.stringify(mVal) !== JSON.stringify(oVal)) diffs[key] = { main: mVal, other: oVal };
  }
  const keys = Object.keys(diffs);
  if (keys.length === 0) {
    return { id, status: 'pass', detail: `${label} matches main document across ua, UA-CH, platform, hardwareConcurrency, deviceMemory, languages, timezone, webgl, webgpu` };
  }
  return {
    id,
    status: 'fail',
    detail: `${label} drifted from main document on: ${keys.join(', ')}`,
    actual: Object.fromEntries(keys.map(k => [k, diffs[k].other])),
    expected: Object.fromEntries(keys.map(k => [k, diffs[k].main]))
  };
}

function checkUaChParity(main: EnvMeasurement, engine: string): ProbeCheck {
  const isGecko = engine === 'firefox' || engine === 'camoufox';
  if (!main.uaData) {
    return {
      id: 'ua_ch_parity',
      status: isGecko ? 'not_verified' : 'fail',
      detail: isGecko ? 'navigator.userAgentData is not implemented on Gecko engines' : 'navigator.userAgentData is missing on Chromium engine'
    };
  }
  if (main.uaData.error || !main.uaData.highEntropy) {
    return { id: 'ua_ch_parity', status: 'fail', detail: `getHighEntropyValues failed: ${main.uaData.error ?? 'empty'}` };
  }
  const high = main.uaData.highEntropy;
  const ua = main.ua;
  const mismatches: string[] = [];
  const plat = String(high.platform ?? '');
  if (plat === 'Windows' && !ua.includes('Windows NT')) mismatches.push('platform=Windows vs UA');
  if (plat === 'macOS' && !ua.includes('Macintosh')) mismatches.push('platform=macOS vs UA');
  if (plat === 'Linux' && !ua.includes('Linux')) mismatches.push('platform=Linux vs UA');
  if (plat === 'Android' && !ua.includes('Android')) mismatches.push('platform=Android vs UA');
  if (!plat) mismatches.push('empty high-entropy platform');
  const uaMajor = /Chrome\/(\d+)\./.exec(ua)?.[1];
  if (uaMajor) {
    const fullList = high.fullVersionList ?? [];
    const hasMatch = fullList.some(b => /Chrome|Chromium|Edge/i.test(b.brand) && b.version.startsWith(`${uaMajor}.`))
      || (main.uaData.brands ?? []).some(b => /Chrome|Chromium|Edge/i.test(b.brand) && b.version === uaMajor);
    if (!hasMatch) mismatches.push(`Chrome major ${uaMajor} missing from UA-CH brands/fullVersionList`);
  }
  if (Boolean(main.uaData.mobile) !== /\bMobile\b/.test(ua)) mismatches.push('mobile flag mismatches UA');
  if (mismatches.length) {
    return { id: 'ua_ch_parity', status: 'fail', detail: `UA-CH parity mismatch: ${mismatches.join('; ')}`, actual: high, expected: ua };
  }
  return { id: 'ua_ch_parity', status: 'pass', detail: `UA-CH high-entropy platform="${plat}" and versions align with User-Agent` };
}

function checkScreenDprMatchMedia(main: EnvMeasurement): ProbeCheck {
  const s = main.screen;
  const dpr = main.dpr;
  const mm = main.matchMedia;
  if (!s || dpr === null || dpr === undefined || !mm) {
    return { id: 'screen_dpr_matchmedia', status: 'fail', detail: 'screen, devicePixelRatio, or matchMedia unavailable' };
  }
  const problems: string[] = [];
  if (s.width <= 0 || s.height <= 0) problems.push('non-positive screen dimensions');
  if (s.availWidth > s.width || s.availHeight > s.height) problems.push('avail dimensions exceed screen dimensions');
  if (dpr <= 0) problems.push(`invalid DPR ${dpr}`);
  if (mm.dprMatches !== true) problems.push(`matchMedia(resolution: ${dpr}dppx) returned ${String(mm.dprMatches)}`);
  if (mm.dprExceedsMatches !== false) problems.push(`matchMedia(min-resolution: ${dpr + 1}dppx) returned ${String(mm.dprExceedsMatches)}`);
  if (problems.length) {
    return { id: 'screen_dpr_matchmedia', status: 'fail', detail: problems.join('; '), actual: { screen: s, dpr, matchMedia: mm } };
  }
  return { id: 'screen_dpr_matchmedia', status: 'pass', detail: `screen ${s.width}x${s.height} (avail ${s.availWidth}x${s.availHeight}) and DPR ${dpr} agree with matchMedia` };
}

function checkCanvasIdempotence(canvas: RawProbeData['canvas']): ProbeCheck {
  const validPng = typeof canvas.first === 'string' && canvas.first.startsWith('data:image/png;base64,') && canvas.length > 64;
  if (!validPng) return { id: 'canvas_idempotence', status: 'fail', detail: 'canvas.toDataURL() did not return a valid PNG data URL' };
  if (!canvas.equal) return { id: 'canvas_idempotence', status: 'fail', detail: 'consecutive canvas.toDataURL() calls drifted (non-idempotent canvas mutation)' };
  return { id: 'canvas_idempotence', status: 'pass', detail: `consecutive canvas.toDataURL() reads are identical (${canvas.length} bytes)` };
}

function checkRectAgreement(rect: RawProbeData['rect']): ProbeCheck {
  const b = rect.bounding;
  const c = rect.firstClient;
  if (!c || rect.clientCount < 1) {
    return { id: 'rect_agreement', status: 'fail', detail: 'getClientRects() returned no rects for visible probe element' };
  }
  const ok = b.x === c.x && b.y === c.y && b.width === c.width && b.height === c.height;
  return {
    id: 'rect_agreement',
    status: ok ? 'pass' : 'fail',
    detail: ok ? 'getBoundingClientRect() and getClientRects()[0] agree exactly' : 'getBoundingClientRect() diverges from getClientRects()[0]',
    actual: b,
    expected: c
  };
}

function checkNoWmGlobals(wm: RawProbeData['wmGlobals']): ProbeCheck {
  const leaks = [
    ...wm.window.map(k => `window.${k}`),
    ...wm.windowSymbols.map(k => `window[Symbol(${k})]`),
    ...wm.functionToString.map(k => `Function.prototype.toString.${k}`),
    ...wm.navigatorPrototype.map(k => `Navigator.prototype.${k}`)
  ];
  return {
    id: 'no_wm_globals',
    status: leaks.length === 0 ? 'pass' : 'fail',
    detail: leaks.length === 0 ? 'zero __wm* own properties on window or Function.prototype.toString' : `detected leaked __wm* properties: ${leaks.join(', ')}`,
    actual: leaks,
    expected: []
  };
}

function checkNoPrepareStackTrace(stackProbe: RawProbeData['stackProbe']): ProbeCheck {
  if (!stackProbe.supported) {
    return { id: 'no_prepare_stack_trace', status: 'not_verified', detail: 'Error.captureStackTrace is V8-specific; not applicable on this engine' };
  }
  const ok = stackProbe.hits === 0;
  return {
    id: 'no_prepare_stack_trace',
    status: ok ? 'pass' : 'fail',
    detail: ok ? 'Error.prepareStackTrace was never triggered (0 hits) during probe and snapshot/evaluate' : `Error.prepareStackTrace was triggered ${stackProbe.hits} time(s) (CDP Runtime.enable leak)`,
    actual: stackProbe.hits,
    expected: 0
  };
}

function checkWebRtc(isProxied: boolean, webrtc?: { supported: boolean; candidates: string[] }): ProbeCheck {
  if (!isProxied) {
    return { id: 'webrtc_no_rfc1918', status: 'not_verified', detail: 'Profile uses direct/system routing (no explicit proxy); WebRTC leak check skipped' };
  }
  if (!webrtc || !webrtc.supported || webrtc.candidates.length === 0) {
    return { id: 'webrtc_no_rfc1918', status: 'not_verified', detail: 'No ICE candidates emitted (offline loopback or WebRTC disabled); refusing vacuous pass' };
  }
  const ips = extractIpv4Addresses(webrtc.candidates);
  const leaked = ips.filter(isRfc1918OrLinkLocal);
  if (leaked.length > 0) {
    return { id: 'webrtc_no_rfc1918', status: 'fail', detail: `RFC1918/link-local IP(s) leaked in WebRTC ICE candidates: ${leaked.join(', ')}`, actual: leaked, expected: [] };
  }
  return { id: 'webrtc_no_rfc1918', status: 'pass', detail: `inspected ${webrtc.candidates.length} ICE candidate(s); zero RFC1918 private IPs leaked` };
}

async function checkProfileIsolation(page: Page, comparePage: Page | undefined, storageUrl: string): Promise<ProbeCheck> {
  if (!comparePage) {
    return { id: 'profile_isolation', status: 'not_verified', detail: 'single-profile run: provide compareProfile to verify cross-profile cookie/localStorage isolation' };
  }
  const token = `wm_iso_${randomBytes(8).toString('hex')}`;
  await page.goto(storageUrl, { waitUntil: 'load' });
  await page.evaluate(tok => {
    document.cookie = `probe_iso=${tok}; path=/`;
    localStorage.setItem('probe_iso', tok);
  }, token);
  try {
    await comparePage.goto(storageUrl, { waitUntil: 'load' });
    const seen = await comparePage.evaluate(() => ({
      cookie: document.cookie,
      storage: localStorage.getItem('probe_iso')
    }));
    const leaked = seen.cookie.includes(token) || seen.storage === token;
    return {
      id: 'profile_isolation',
      status: leaked ? 'fail' : 'pass',
      detail: leaked ? 'comparison profile observed cookie or localStorage token written by primary profile' : 'cookies and localStorage are isolated between profiles',
      actual: { cookieLeaked: seen.cookie.includes(token), localStorageLeaked: seen.storage === token },
      expected: { cookieLeaked: false, localStorageLeaked: false }
    };
  } finally {
    await page.evaluate(() => {
      document.cookie = 'probe_iso=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
      localStorage.removeItem('probe_iso');
    }).catch(() => undefined);
  }
}

function formFactors(raw: RawProbeData): ProbeCheck {
  const read = (env: EnvMeasurement) => env?.uaData?.highEntropy?.formFactors ?? null;
  const actual = { page:read(raw.main), frame:read(raw.frame), dedicated:read(raw.worker),
    shared:read(raw.sharedWorker), service:read(raw.serviceWorker) };
  const values = Object.values(actual);
  const different = new Set(values.filter(Array.isArray).map(v => JSON.stringify(v))).size > 1;
  const complete = values.every(v => Array.isArray(v) && v.length > 0);
  return { id:'form_factors', status:different?'fail':complete?'pass':'not_verified',
    actual, detail:'UA-CH formFactors: '+JSON.stringify(actual) };
}

function buildReport(profile: string, engine: string, checks: ProbeCheck[]): LiveProbeReport {
  const pass = checks.filter(c => c.status === 'pass').length;
  const fail = checks.filter(c => c.status === 'fail').length;
  const warnings = checks.filter(c => c.status === 'warning').length;
  const notVerifiedChecks = checks.filter(c => c.status === 'not_verified');
  const notVerified: Array<{ id: string; reason: string }> = [
    ...notVerifiedChecks.map(c => ({ id: c.id, reason: c.detail })),
    ...OUT_OF_SCOPE_NOT_VERIFIED.map(item => ({ ...item }))
  ];
  const notVerifiedReasons = Object.fromEntries(notVerified.map(item => [item.id, item.reason]));
  return {
    profile,
    engine,
    mode: 'live-browser-probe',
    probedAt: new Date().toISOString(),
    checks,
    summary: { total: checks.length, pass, fail, warnings, notVerified: notVerifiedChecks.length, ok: fail === 0 },
    notVerified,
    notVerifiedReasons
  };
}

/** Run the full live-browser probe suite on an already-opened Playwright page against a local probeFixture. */
export async function probePage(input: PageProbeInput): Promise<LiveProbeReport> {
  const { page, fixture, profile, engine, isProxied } = input;
  if (page.url() !== fixture.mainUrl) await page.goto(fixture.mainUrl, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean((window as unknown as { probeHarness?: unknown }).probeHarness), undefined, { timeout: 5000 });
  if (input.beforeCollect) await input.beforeCollect(page);

  // Trigger console.debug(new Error(...)) and normal snapshot/evaluate while Error.prepareStackTrace trap is armed.
  await page.evaluate(() => (window as unknown as { probeHarness: { triggerStackProbe(): number } }).probeHarness.triggerStackProbe());
  if (input.triggerSnapshot) await input.triggerSnapshot();
  else await page.evaluate(() => document.getElementById('probe-btn')?.textContent ?? '');

  const raw = await page.evaluate(async ([runWebRtc, onPhone]) => {
    const h = (window as unknown as { probeHarness: Record<string, () => Promise<unknown> | unknown> }).probeHarness;
    const main = await h.collectMain();
    const [worker, frame, sharedWorker, serviceWorker] = await Promise.all([
      h.collectWorker(), h.collectFrame(), h.collectSharedWorker(), h.collectService()
    ]);
    const natives = h.collectNatives();
    const canvas = h.collectCanvas();
    const rect = h.collectRect();
    const wmGlobals = h.collectWmGlobals();
    const stackProbe = h.getStackProbe();
    const webrtc = runWebRtc ? await h.collectWebRtc() : undefined;
    const phone = onPhone ? await h.collectPhone() : undefined;
    return { main, worker, frame, sharedWorker, serviceWorker, natives, canvas, rect, wmGlobals, stackProbe, webrtc, phone };
  }, [isProxied, Boolean(input.layout)]) as RawProbeData;

  const isolation = await checkProfileIsolation(page, input.comparePage, fixture.storageUrl);
  const checks: ProbeCheck[] = [
    ...(input.layout ? phoneChecks(input.layout, raw.main, { layoutOnly: input.layoutOnly, surfaces: { frame: raw.frame, worker: raw.worker, sharedWorker: raw.sharedWorker, serviceWorker: raw.serviceWorker }, page: raw.phone }) : []),
    checkWebdriver(raw.main),
    formFactors(raw),
    compareParity('worker_parity', 'Dedicated Worker', raw.main, raw.worker, Boolean(raw.worker?.unavailable)),
    compareParity('shared_worker_parity', 'Shared Worker', raw.main, raw.sharedWorker, Boolean(raw.sharedWorker?.unavailable)),
    compareParity('service_worker_parity', 'Service Worker', raw.main, raw.serviceWorker, Boolean(raw.serviceWorker?.unavailable)),
    compareParity('oopif_parity', 'Cross-port OOPIF', raw.main, raw.frame, true),
    ...coherenceChecks(raw.main, raw.natives, fixture.requests),
    checkUaChParity(raw.main, engine),
    checkScreenDprMatchMedia(raw.main),
    checkCanvasIdempotence(raw.canvas),
    checkRectAgreement(raw.rect),
    checkNoWmGlobals(raw.wmGlobals),
    checkNoPrepareStackTrace(raw.stackProbe),
    checkWebRtc(isProxied, raw.webrtc),
    isolation
  ];
  return buildReport(profile, engine, checks);
}

/**
 * Open a throwaway probe tab through Waymark's normal engine path (including StealthCdpProxy),
 * collect live browser measurements on the offline loopback fixture, and reliably close the tab in `finally` (#98).
 */
export async function runLiveFingerprintProbe(runtime: LiveProbeRuntimePort, options: LiveProbeOptions = {}): Promise<LiveProbeReport> {
  const profile = checkProfile(runtime.config, options.profile);
  const compareProfile = options.compareProfile ? checkProfile(runtime.config, options.compareProfile) : undefined;
  const effectiveCompare = compareProfile && compareProfile !== profile ? compareProfile : undefined;
  const fixture = await startProbeFixture(options.fixtureOptions);
  let mainTabId: number | undefined;
  let compareTabId: number | undefined;
  try {
    const opened = await runtime.openTab(fixture.mainUrl, profile);
    mainTabId = opened.id;
    const page = runtime.livePage(mainTabId);
    let comparePage: Page | undefined;
    if (effectiveCompare) {
      const other = await runtime.openTab(fixture.storageUrl, effectiveCompare);
      compareTabId = other.id;
      comparePage = runtime.livePage(compareTabId);
    }
    const engine = runtime.engineOf(page);
    return await probePage({
      layout: deviceSettingsOf(runtime.config, profile)?.layout,
      layoutOnly: prepareIdentityMode(runtime.config, profile, false).mode === 'host',
      page,
      fixture,
      profile,
      engine,
      isProxied: usesProxy(runtime.config, profile),
      triggerSnapshot: async () => {
        await runtime.snapshot(mainTabId!);
        // A picture used to cost the page its screen (#178): measure after one, as sites do.
        await runtime.screenshot?.(mainTabId!);
        await page.waitForTimeout(150);
      },
      comparePage,
      beforeCollect: options.beforeCollect
    });
  } finally {
    if (compareTabId !== undefined) await runtime.closeTab(compareTabId).catch(() => undefined);
    if (mainTabId !== undefined) await runtime.closeTab(mainTabId).catch(() => undefined);
    await fixture.close().catch(() => undefined);
  }
}
