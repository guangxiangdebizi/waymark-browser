import { WaymarkError, usage } from '../../errors.js';
import { checkProfile, DEFAULT_PROFILE, isAnonymousProfile, profileNames, usesProxy } from '../../profiles.js';
import { resolveDownloadTargetUrl } from '../actTargeting.js';
import { AuthProbe, type AuthCheckInput, type AuthStatusResult } from '../AuthProbe.js';
import { cookieRestoreInfo, domainMatches, readCdpCookies, toPlaywright, type CookieRecord } from '../Cookies.js';
import type { DownloadRecord } from '../Downloads.js';
import { validateFiles } from '../media/Uploads.js';
import { resolveUploadTarget } from '../media/uploadTarget.js';
import type { PageFrom, PageRef } from '../PageRef.js';
import { mergeTargetQuery, type TargetQuery } from '../perception/isolatedTarget.js';
import { discoverSources, publicSource, type BrowserSource } from '../cookies/browserDiscovery.js';
import { extractFromSource, selectSource } from '../cookies/cookieExtractor.js';
import { checkRefs, collectTakenOverOrigins, hasTargetQuery, message, readBrowserUserAgent, safeAddress } from '../runtimeHelpers.js';
import type { RuntimeState } from '../session/RuntimeState.js';

export interface CookieActionOptions {
  domains?: string[];
  cookies?: CookieRecord[];
  fromCdp?: string;
  fromBrowser?: string;
  includeSso?: boolean;
  allowAnonymousImport?: boolean;
  profile?: string;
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
    await this.s.ops.launch();
    const profile = checkProfile(this.s.config, options.profile);
    const jar = await this.s.jarFor(profile);
    const named = profile !== DEFAULT_PROFILE ? { profile } : {};
    if (action === 'export') {
      const list = (await jar.cookies()).filter(cookie => domainMatches(cookie.domain, options.domains));
      this.s.audit.record({ action: 'cookies.export', status: 'success', detail: { count: list.length, domains: [...new Set(list.map(c => c.domain))], ...named } });
      return { count: list.length, cookies: list, ...named };
    }
    return await this.importCookies(jar, profile, named, options);
  }

  private async importCookies(jar: { addCookies(c: any[]): Promise<void> }, profile: string, named: { profile?: string }, options: CookieActionOptions) {
    let source: CookieRecord[] | undefined;
    let extra: Record<string, unknown> = {};
    let from: 'browser' | 'cdp' | 'json';
    if (options.fromBrowser) {
      if (this.isAnonymous(profile) && !options.allowAnonymousImport) {
        throw new WaymarkError('USAGE', `Profile ${profile} is an anonymous/pool profile; reusing a local browser's cookies into it is refused so it cannot be linked to a real identity. Pass allowAnonymousImport:true to override.`, { profile });
      }
      const chosen = selectSource(discoverSources(), options.fromBrowser);
      const result = await extractFromSource(chosen, { domains: options.domains, includeSso: options.includeSso, pythonCommand: this.s.config.challenge.pythonCommand, pythonFallback: this.s.config.challenge.pythonFallback });
      source = result.cookies; from = 'browser';
      extra = { browser: chosen.browser, sourceProfile: chosen.profile, channel: result.channel, ...(result.v20Skipped ? { v20Skipped: result.v20Skipped } : {}), ...(result.warnings.length ? { warnings: result.warnings } : {}) };
    } else {
      source = options.cookies ?? (options.fromCdp ? await readCdpCookies(options.fromCdp) : undefined);
      from = options.fromCdp ? 'cdp' : 'json';
      if (!source) throw new WaymarkError('USAGE', 'import needs cookies (a JSON array), fromCdp (a DevTools endpoint such as http://127.0.0.1:9222), or fromBrowser (a browser name from cookies {"action":"sources"}).');
    }
    const list = source.filter(c => c?.name && c.domain && domainMatches(c.domain, from === 'browser' ? undefined : options.domains)).map(toPlaywright);
    if (list.length) await jar.addCookies(list);
    const domains = [...new Set(list.map(c => c.domain))];
    this.s.audit.record({ action: 'cookies.import', status: 'success', detail: { count: list.length, domains, from, ...(extra.v20Skipped ? { v20Skipped: extra.v20Skipped } : {}), ...named } });
    return { imported: list.length, domains, from, ...extra, ...named };
  }

  async authStatus(input: AuthCheckInput & { profile?: string } = {}): Promise<AuthStatusResult & { profile?: string; profiles?: string[] }> {
    this.s.assertNotPaused();
    await this.s.ops.launch();
    this.s.assertNotPaused();
    const profile = checkProfile(this.s.config, input.profile);
    const jar = await this.s.jarFor(profile);
    const browserFetch = this.s.fetchFor(profile);
    if (!this.s.driver && input.mode !== 'cookies' && usesProxy(this.s.config, profile)) {
      throw new WaymarkError('USAGE', `Profile ${profile} uses a proxy, and with the Chrome driver Waymark's own requests cannot; use mode "cookies", or the desktop app.`, { profile, example: { mode: 'cookies' } });
    }
    let probe = this.s.authProbes.get(profile);
    if (!probe) {
      probe = new AuthProbe({
        jar: () => profile === DEFAULT_PROFILE && this.s.driver ? this.s.context! : jar,
        recipes: this.s.config.auth?.recipes, sites: this.s.config.auth?.sites,
        persistSessionCookies: this.s.driver ? this.s.config.browser.persistSessionCookies !== false : false,
        refuseOrigins: [`http://${this.s.config.server.host}:${this.s.config.server.port}`],
        userAgent: () => readBrowserUserAgent(this.s.pages, this.s.context, id => this.s.guard(id)),
        takeover: () => collectTakenOverOrigins(this.s.pages, id => this.s.guard(id)),
        restoreInfo: () => cookieRestoreInfo(profile),
        ...(browserFetch ? { browserFetch } : {})
      });
      this.s.authProbes.set(profile, probe);
    }
    const started = Date.now(), { profile: _asked, ...checkInput } = input, result = await probe.check(checkInput);
    const names = profileNames(this.s.config);
    this.s.audit.record({ action: 'auth.check', status: 'info', durationMs: Date.now() - started, detail: { mode: input.mode ?? 'probe', ...(profile !== DEFAULT_PROFILE ? { profile } : {}), sites: result.sites.map(({ site, state, method }) => ({ site, state, ...(method ? { method } : {}) })) } });
    return names.length > 1 ? { profile, ...result, profiles: names } : result;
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
    const guard = () => { this.s.writeGuard(target.id); this.s.assertNotPaused(); this.s.assertAllowed(target.id); };
    const auditTarget = ref ? { ref } : targeted ? mergeTargetQuery(targetQuery!) : undefined;
    await this.s.claim(target.id, true);
    try {
      await this.s.recheckHook(target.id);
      guard();
      const paths = selected.map(file => file.path);
      if (targeted) {
        const resolved = await resolveUploadTarget(page, mergeTargetQuery(targetQuery!), this.s.timeout());
        await this.s.uploads.selectResolved(page, this.s.uploadOwner(), paths, resolved, this.s.timeout(), guard, pt => this.s.pointerInvoke({ page, x: pt.x, y: pt.y }));
      } else {
        const locator = ref ? await this.s.ops.liveLocator(target.id, ref) : undefined;
        await this.s.uploads.select(page, this.s.uploadOwner(), paths, locator, this.s.timeout(), guard);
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
        if (!address) throw new Error(`Ref ${input.ref} is not a link with an address. Download by ref works for links (a[href]); for a button that makes the file in the page, find the file's address (read --html) and download that url.`);
      } else if (targeted) address = await resolveDownloadTargetUrl(page, input, this.s.timeout());
      const resolved = new URL(address!, page.url()).href, profile = await this.s.profileOf(pageId), jar = await this.s.jarFor(profile);
      const userAgent = await page.evaluate('navigator.userAgent').catch(() => undefined) as string | undefined;
      const record = await this.s.downloads.fetch({
        url: resolved, pageId, maxBytes: input.maxBytes, timeoutMs: input.timeoutMs, userAgent, referer: page.url(), fetch: this.s.fetchFor(profile, resolved),
        refuseOrigins: [`http://${this.s.config.server.host}:${this.s.config.server.port}`],
        cookies: async url => (await jar.cookies([url])).map(cookie => `${cookie.name}=${cookie.value}`).join('; ')
      });
      const state = await this.s.ops.pageState(page);
      this.s.audit.record({ pageId, action: 'download', target: { url: resolved, ...(input.ref ? { ref: input.ref } : {}) }, before: state, after: state, durationMs: Date.now() - start, status: record.status === 'saved' ? 'success' : 'warning',
        detail: { id: record.id, name: record.name, bytes: record.bytes, sha256: record.sha256, contentType: record.contentType, scan: record.scan, executable: record.executable, status: record.status } });
      const inline = input.inline && record.status === 'saved' && record.bytes <= 4 * 1024 * 1024 ? { base64: (await this.s.downloads.read(record.id, 0, record.bytes || 1)).base64 } : {};
      return { ...record, ...this.s.echo(target), pageUrl: state.url, ...inline };
    } catch (error) {
      this.s.audit.record({ pageId, action: 'download', target: { url: address ? safeAddress(address, page.url()) : undefined, ...(input.ref ? { ref: input.ref } : {}) }, durationMs: Date.now() - start, status: 'failure', error: message(error) });
      throw error;
    } finally { this.s.release(pageId); }
  }
}
