import { WaymarkError, usage } from '../../errors.js';
import { throwIfUserAborted } from '../../core/abortRegistry.js';
import { callSignal } from '../../core/callSignal.js';
import { profileVisible } from '../../core/auth/access.js';
import { checkProfile, DEFAULT_PROFILE, isAnonymousProfile, profileNames } from '../../profiles.js';
import { resolveDownloadTargetUrl } from '../actTargeting.js';
import { AuthProbe, type AuthCheckInput, type AuthStatusResult, type CookieJar } from '../AuthProbe.js';
import { ownRequests } from '../network/ProfileTransport.js';
import { profileExternalEngine } from '../session/profileCookieJar.js';
import { assertDevToolsNearby, cookieRestoreInfo, domainMatches, readCdpCookies, toPlaywright, type CookieRecord } from '../Cookies.js';
import { downloadDetail, type DownloadRecord } from '../Downloads.js';
import { validateFiles } from '../media/Uploads.js';
import { resolveUploadTarget } from '../media/uploadTarget.js';
import type { PageFrom, PageRef } from '../PageRef.js';
import { mergeTargetQuery, type TargetQuery } from '../perception/isolatedTarget.js';
import { IMPORT_PARTS, ProfileImport, type ImportPart } from './ProfileImport.js';
import { discoverSources, publicSource, type BrowserSource } from '../cookies/browserDiscovery.js';
import { keepsSessions } from '../cookies/engineCookies.js';
import { extractFromSource, selectSource } from '../cookies/cookieExtractor.js';
import { expandSsoDomains, fingerprintBound, regionalVariants } from '../cookies/ssoDomains.js';
import { readCdpLocalStorage, writeLocalStorage } from '../cookies/storageTransfer.js';
import { writeCookies } from '../cookies/verifyCookies.js';
import type { BrowserContext } from 'playwright-core';
import { checkRefs, collectTakenOverOrigins, hasTargetQuery, message, readBrowserUserAgent, safeAddress } from '../runtimeHelpers.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { fetchForTab } from '../session/tabDownload.js';

export interface CookieActionOptions {
  domains?: string[];
  cookies?: CookieRecord[];
  fromCdp?: string;
  fromBrowser?: string;
  includeSso?: boolean;
  allowAnonymousImport?: boolean;
  profile?: string;
  /** Also carry the site storage of the requested domains (#87): with fromCdp their localStorage, with fromBrowser as the part "storage". */
  includeStorage?: boolean;
  /** fromBrowser: what to take. Only the cookies when left out. */
  parts?: ImportPart[];
}

/** What an import takes. Checked by name here, since every way in (MCP, HTTP, CLI) comes past. */
function partsOf(action: string, { parts, includeStorage, fromBrowser }: CookieActionOptions): ImportPart[] {
  if (!parts) return includeStorage ? ['cookies', 'storage'] : ['cookies'];
  if (action !== 'import' || !fromBrowser || !parts.length || parts.some(part => !IMPORT_PARTS.includes(part))) {
    throw new WaymarkError('USAGE', `parts goes with import fromBrowser and is a list of ${IMPORT_PARTS.join(', ')}. Nothing was imported.`, { example: { action: 'import', fromBrowser: 'chrome', domains: ['example.com'], parts: ['cookies', 'storage'] } });
  }
  return IMPORT_PARTS.filter(part => parts.includes(part) || part === 'storage' && includeStorage);
}

export class CookieAuthService {
  constructor(private readonly s: RuntimeState) {}

  private isAnonymous(profile: string): boolean {
    return isAnonymousProfile(this.s.config, profile);
  }

  autoReusePolicy(profile: string): { autoReuse: 'off' | 'allowlist' | 'auto'; domains?: string[]; browsers?: string[]; blocked?: string } {
    const cookies = this.s.config.profiles?.[profile]?.cookies ?? {};
    const autoReuse = cookies.autoReuse ?? 'off';
    if (autoReuse !== 'off' && this.isAnonymous(profile)) return { autoReuse: 'off', blocked: 'anonymous/pool profile' };
    return { autoReuse, ...(cookies.autoReuseDomains ? { domains: cookies.autoReuseDomains } : {}), ...(cookies.autoReuseBrowsers ? { browsers: cookies.autoReuseBrowsers } : {}) };
  }

  sources(): { sources: BrowserSource[] } {
    const found = discoverSources();
    this.s.audit.record({ action: 'cookies.sources', status: 'info', detail: { count: found.length, browsers: [...new Set(found.map(s => s.browser))] } });
    return { sources: found.map(publicSource) };
  }

  async maybeAutoReuse(profile: string, url: string): Promise<void> {
    let host = '';
    try { const parsed = new URL(url); if (!/^https?:$/.test(parsed.protocol)) return; host = parsed.hostname.toLowerCase(); } catch { return; }
    const policy = this.autoReusePolicy(profile);
    if (policy.autoReuse === 'off' || !host) return;
    if (policy.autoReuse === 'allowlist' && !(policy.domains?.some(d => domainMatches(host, [d])))) return;
    const key = `${profile}:${host}`;
    if (this.s.autoReusedHosts.has(key)) return;
    this.s.autoReusedHosts.add(key);
    try {
      const jar = await this.s.jarFor(profile);
      const existing = await jar.cookies([url]).catch(() => []);
      if (existing.length > 0) return;
      const candidates = discoverSources().filter(s => !policy.browsers?.length || policy.browsers.includes(s.browser));
      for (const src of candidates) {
        const res = await extractFromSource(src, { domains: [host], includeSso: true, pythonCommand: this.s.config.challenge.pythonCommand, pythonFallback: this.s.config.challenge.pythonFallback }).catch(() => undefined);
        const list = res?.cookies.filter(c => c.name && c.domain).map(toPlaywright) ?? [];
        if (!list.length) continue;
        await jar.addCookies(list);
        this.s.audit.record({ action: 'cookies.auto_reuse', status: 'info', detail: { profile, browser: src.browser, count: list.length, domains: [...new Set(list.map(c => c.domain))] } });
        return;
      }
    } catch { /* auto-reuse is best-effort and never blocks navigation */ }
  }

  async cookies(action: 'export' | 'import' | 'sources', options: CookieActionOptions = {}): Promise<unknown> {
    if (action === 'sources') return this.sources();
    const profile = checkProfile(this.s.config, options.profile);
    const named = profile !== DEFAULT_PROFILE ? { profile } : {};
    if (action === 'import' && options.fromBrowser && this.isAnonymous(profile) && !options.allowAnonymousImport) {
      throw new WaymarkError('USAGE', `Profile ${profile} is an anonymous/pool profile; importing a local browser identity is not allowed.`, { profile });
    }
    if (action === 'import' && options.fromCdp) assertDevToolsNearby(options.fromCdp);
    const parts = partsOf(action, options);
    if (parts.includes('storage') && !(action === 'import' && (options.fromCdp || options.fromBrowser) && options.domains?.length)) {
      throw new WaymarkError('USAGE', 'Site storage comes with import, fromBrowser or fromCdp, and domains: it is read only for the sites named. Nothing was imported.', { example: { action: 'import', fromCdp: 'http://127.0.0.1:9222', domains: ['qcc.com'], includeStorage: true } });
    }
    // Both live channels take a site's SSO companion hosts with it (#87); before, only fromBrowser did.
    const domains = action === 'import' && (options.fromBrowser || options.fromCdp)
      ? expandSsoDomains(options.domains, options.includeSso !== false) : options.domains;
    const gate = await this.s.privilegedHook({ kind: `cookies.${action}`, url: 'about:blank', domains, ...(parts.some(part => part !== 'cookies') ? { parts } : {}) });
    if (gate?.dryRun) return action === 'export'
      ? { ...gate.dryRun, count: 0, cookies: [], ...named }
      : { ...gate.dryRun, imported: 0, domains: [], ...named };
    await this.s.ops.launch();
    if (action === 'import' && options.fromBrowser && parts.some(part => part !== 'cookies')) return await this.importProfile(profile, named, { ...options, domains }, parts, options.domains ?? []);
    const jar = await this.s.jarFor(profile);
    if (action === 'export') {
      const list = (await jar.cookies()).filter(cookie => domainMatches(cookie.domain, options.domains));
      this.s.audit.record({ action: 'cookies.export', status: 'success', detail: { count: list.length, domains: [...new Set(list.map(c => c.domain))], ...named } });
      return { count: list.length, cookies: list, ...named };
    }
    return await this.importCookies(jar, profile, named, { ...options, domains });
  }

  private async importCookies(jar: CookieJar, profile: string, named: { profile?: string }, options: CookieActionOptions) {
    let source: CookieRecord[] | undefined;
    let extra: Record<string, unknown> = {};
    let from: 'browser' | 'cdp' | 'json';
    if (options.fromBrowser) {
      const chosen = selectSource(discoverSources(), options.fromBrowser);
      const result = await extractFromSource(chosen, { domains: options.domains, includeSso: options.includeSso, pythonCommand: this.s.config.challenge.pythonCommand, pythonFallback: this.s.config.challenge.pythonFallback });
      source = result.cookies; from = 'browser';
      extra = { browser: chosen.browser, sourceProfile: chosen.profile, channel: result.channel, ...(result.v20Skipped ? { v20Skipped: result.v20Skipped } : {}), ...(result.warnings.length ? { warnings: result.warnings } : {}) };
    } else {
      source = options.cookies ?? (options.fromCdp ? await readCdpCookies(options.fromCdp) : undefined);
      from = options.fromCdp ? 'cdp' : 'json';
      if (!source) throw new WaymarkError('USAGE', 'import needs cookies (a JSON array), fromCdp (a DevTools endpoint such as http://127.0.0.1:9222), or fromBrowser (a browser name from cookies {"action":"sources"}).');
    }
    const asked = options.domains?.length ? [...options.domains, ...regionalVariants(options.domains, source.map(c => c?.domain ?? ''))] : options.domains;
    const list = source.filter(c => c?.name && c.domain && domainMatches(c.domain, from === 'browser' ? undefined : asked)).map(toPlaywright);
    throwIfUserAborted(callSignal());
    // Every channel says which cookies are bound to the source's TLS session or fingerprint (#87), and what was written.
    const bound = [...new Set(list.filter(c => fingerprintBound(c.name)).map(c => c.name))];
    if (bound.length && from !== 'browser') extra.warnings = [...(extra.warnings as string[] ?? []), `These cookies are bound to the original TLS session/fingerprint and may not authenticate once copied: ${bound.slice(0, 6).join(', ')}.`];
    const written = await writeCookies(jar, list);
    const storage = options.includeStorage && options.fromCdp ? await this.importStorage(profile, options.fromCdp, options.domains ?? []) : undefined;
    const domains = [...new Set(list.map(c => c.domain))];
    const report = { imported: written.applied, domains, from, ...(written.rejected.length ? { rejected: written.rejected } : {}), ...(bound.length ? { fingerprintBound: bound } : {}), ...(storage ? { storage } : {}) };
    this.s.audit.record({ action: 'cookies.import', status: written.rejected.length ? 'warning' : 'success', detail: { count: written.applied, rejectedCount: written.rejected.length, domains, from, ...(bound.length ? { fingerprintBound: bound } : {}), ...(storage ? { storage: storage.origins } : {}), ...(extra.v20Skipped ? { v20Skipped: extra.v20Skipped } : {}), ...named } });
    return { ...report, ...extra, ...named };
  }

  /** Cookies, site storage, bookmarks and history of an installed browser (#87): files first, while the profile's browser is closed, then what goes through it. */
  private async importProfile(profile: string, named: { profile?: string }, options: CookieActionOptions, parts: ImportPart[], sites: string[]) {
    const source = selectSource(discoverSources(), options.fromBrowser!), work = new ProfileImport(this.s, profile, source, parts, sites);
    try {
      await work.files();
      throwIfUserAborted(callSignal());
      const live = parts.includes('cookies') || parts.includes('storage'), jar = live ? await this.s.jarFor(profile) : undefined;
      const from = { from: 'browser', browser: source.browser, sourceProfile: source.profile, ...named };
      // What went in before stays reported when the cookies cannot be read.
      const cookies = jar && parts.includes('cookies') ? await this.importCookies(jar, profile, named, options).catch(error => ({ imported: 0, domains: [], ...from, warnings: [message(error)] })) : from;
      throwIfUserAborted(callSignal());
      const storage = jar && parts.includes('storage') ? await work.storage(jar) : undefined;
      const { bookmarks, history } = work.report;
      this.s.audit.record({ action: 'cookies.import_parts', status: storage?.skipped.length || [bookmarks, history].some(item => (item as { skipped?: string } | undefined)?.skipped) ? 'warning' : 'success', detail: { parts, browser: source.browser, ...(storage ? { origins: storage.origins.map(({ origin }) => origin) } : {}), ...work.report, ...named } });
      return { ...cookies, ...(storage ? { storage } : {}), ...work.report };
    } finally { await work.drop(); }
  }

  /** localStorage of the named sites from the source browser's open tabs into this profile (#87); values never logged. */
  private async importStorage(profile: string, endpoint: string, domains: string[]) {
    const { found, skipped } = await readCdpLocalStorage(endpoint, domains);
    const jar = await this.s.jarFor(profile) as Partial<BrowserContext>;
    if (typeof jar.newPage !== 'function') return { origins: [], skipped: [...skipped, ...found.map(item => ({ domain: item.origin, reason: 'this profile\'s browser takes no site storage from Waymark (desktop app profile); cookies were imported' }))] };
    const origins = await writeLocalStorage(jar as BrowserContext, found, page => this.s.helperPages.add(page));
    return { origins, skipped };
  }

  async authStatus(input: AuthCheckInput & { profile?: string } = {}): Promise<AuthStatusResult & { profile?: string; profiles?: string[] }> {
    this.s.assertNotPaused();
    await this.s.ops.launch();
    this.s.assertNotPaused();
    const profile = checkProfile(this.s.config, input.profile);
    const externalEngine = profileExternalEngine(this.s, profile);
    await this.s.jarFor(profile);
    let probe = this.s.authProbes.get(profile);
    if (!probe) {
      const routed = this.s.fetchFor(profile);
      const dynamicJar: CookieJar = {
        cookies: async urls => (await this.s.jarFor(profile)).cookies(urls),
        addCookies: async list => (await this.s.jarFor(profile)).addCookies(list),
        clearCookies: async filter => (await this.s.jarFor(profile)).clearCookies(filter),
      };
      probe = new AuthProbe({
        jar: () => dynamicJar,
        recipes: this.s.config.auth?.recipes, sites: this.s.config.auth?.sites,
        persistSessionCookies: this.s.driver && !externalEngine ? this.s.config.browser.persistSessionCookies !== false : keepsSessions(this.s.config, profile),
        refuseOrigins: [`http://${this.s.config.server.host}:${this.s.config.server.port}`],
        userAgent: () => readBrowserUserAgent(this.s.pages, this.s.externalEngines.contextIfOpen(profile) ?? this.s.context, id => this.s.guard(id)),
        takeover: () => collectTakenOverOrigins(this.s.pages, id => this.s.guard(id)),
        restoreInfo: () => cookieRestoreInfo(profile),
        // The window's session has the cookies of the profile's tabs only while those are in the window. From another
        // browser's jar they are sent by the probe itself, and both take the profile's route.
        ...(routed && !externalEngine ? { browserFetch: routed } : { fetch: ownRequests(this.s.config, profile, routed) })
      });
      this.s.authProbes.set(profile, probe);
    }
    const started = Date.now(), { profile: _asked, ...checkInput } = input, result = await probe.check(checkInput);
    const names = profileNames(this.s.config);
    this.s.audit.record({ action: 'auth.check', status: 'info', durationMs: Date.now() - started, detail: { mode: input.mode ?? 'probe', ...(profile !== DEFAULT_PROFILE ? { profile } : {}), sites: result.sites.map(({ site, state, method }) => ({ site, state, ...(method ? { method } : {}) })) } });
    return names.length > 1 ? { profile, ...result, profiles: names.filter(profileVisible) } : result;
  }

  async upload(
    pageRef: PageRef | undefined,
    ref: string | undefined,
    files: string[],
    targetQuery?: Partial<TargetQuery> & { find?: TargetQuery; target?: TargetQuery }
  ) {
    const targeted = Boolean(targetQuery && hasTargetQuery(targetQuery));
    if (ref && targeted) throw usage('upload takes either ref or a target query, not both.');
    const target = await this.s.ops.enter(pageRef, 'write'), page = this.s.page(target.id);
    const selected = await validateFiles(files, this.s.config);
    const gate = await this.s.privilegedHook({ kind: 'upload', url: page.url(), pageId: target.id, files: selected.map(file => file.name) });
    if (gate?.dryRun) return { pageId: target.id, ...this.s.echo(target), ...gate.dryRun, files: selected.map(file => file.name) };
    const guard = () => { throwIfUserAborted(callSignal()); this.s.writeGuard(target.id); this.s.assertNotPaused(); this.s.assertAllowed(target.id); };
    const auditTarget = ref ? { ref } : targeted ? mergeTargetQuery(targetQuery!) : undefined;
    await this.s.claim(target.id, true);
    try {
      // A snapshot may still be capturing its frame. As for an ordinary click,
      // let it finish before measuring the upload control or dispatching input.
      await this.s.captureDone(page);
      await this.s.recheckHook(target.id);
      guard();
      this.s.acted.add(target.id);
      const paths = selected.map(file => file.path), startedAt = Date.now();
      if (targeted) {
        const resolved = await resolveUploadTarget(page, mergeTargetQuery(targetQuery!), selected.map(file => file.name), this.s.timeout());
        await this.s.uploads.selectResolved(page, this.s.uploadOwner(), paths, resolved, this.s.timeout(), guard, pt => this.s.pointerInvoke({ page, x: pt.x, y: pt.y }), startedAt);
      } else {
        const locator = ref ? await this.s.ops.liveLocator(target.id, ref) : undefined;
        await this.s.uploads.select(page, this.s.uploadOwner(), paths, locator, this.s.timeout(), guard, startedAt);
      }
      const detail = { files: selected.map(({ name, bytes }) => ({ name, bytes })) }, after = await this.s.ops.pageState(page);
      this.s.audit.record({ action: 'upload', status: 'success', pageId: target.id, ...(auditTarget ? { target: auditTarget } : {}), after, detail });
      return { ok: true, ...this.s.echo(target), ...after, ...detail };
    } catch (error) {
      this.s.audit.record({ action: 'upload', status: 'failure', pageId: target.id, ...(auditTarget ? { target: auditTarget } : {}), error: message(error) });
      throw error;
    } finally { this.s.release(target.id); }
  }

  async download(pageRef: PageRef | undefined, input: { url?: string; ref?: string; maxBytes?: number; timeoutMs?: number; inline?: boolean } & TargetQuery & { find?: TargetQuery }): Promise<DownloadRecord & { base64?: string; pageUrl: string; page: number; pageFrom?: PageFrom }> {
    const targeted = !input.ref && hasTargetQuery(input);
    if (!targeted && Boolean(input.url) === Boolean(input.ref)) throw usage('download needs either url (an http or https address), ref, or a target query {selector, text, find}', { url: 'https://example.com/report.pdf' });
    if (input.url && (input.ref || targeted)) throw usage('download cannot combine url with ref or target query');
    if (input.ref) checkRefs({ kind: 'click', ref: input.ref });
    if (input.maxBytes !== undefined && !(Number.isInteger(input.maxBytes) && input.maxBytes > 0)) throw usage('maxBytes must be a positive whole number');
    const target = await this.s.ops.enter(pageRef, 'write'), pageId = target.id, page = this.s.page(pageId);
    await this.s.claim(pageId);
    const start = Date.now();
    let address = input.url;
    try {
      if (input.ref) {
        address = await (await this.s.ops.liveLocator(pageId, input.ref)).evaluate(el => {
          const link = el.closest('a[href],area[href]') as HTMLAnchorElement | HTMLAreaElement | null;
          return link ? link.href : '';
        }, undefined, { timeout: this.s.timeout() });
        if (!address) throw new Error(`Ref ${input.ref} is not a link with an address. Download by ref works for links (a[href]); for a button that makes the page save the file, click it: the reply names the file in downloads.`);
      } else if (targeted) address = await resolveDownloadTargetUrl(page, input, this.s.timeout());
      const resolved = new URL(address!, page.url()).href;
      const record = await fetchForTab(this.s, pageId, page, { url: resolved, referer: page.url(), maxBytes: input.maxBytes, timeoutMs: input.timeoutMs });
      const state = await this.s.ops.pageState(page);
      this.s.audit.record({ pageId, action: 'download', target: { url: resolved, ...(input.ref ? { ref: input.ref } : {}) }, before: state, after: state, durationMs: Date.now() - start, status: record.status === 'saved' ? 'success' : 'warning',
        detail: downloadDetail(record) });
      const inline = input.inline && record.status === 'saved' && record.bytes <= 4 * 1024 * 1024 ? { base64: (await this.s.downloads.read(record.id, 0, record.bytes || 1)).base64 } : {};
      return { ...record, ...this.s.echo(target), pageUrl: state.url, ...inline };
    } catch (error) {
      this.s.audit.record({ pageId, action: 'download', target: { url: address ? safeAddress(address, page.url()) : undefined, ...(input.ref ? { ref: input.ref } : {}) }, durationMs: Date.now() - start, status: 'failure', error: message(error) });
      throw error;
    } finally { this.s.release(pageId); }
  }
}
