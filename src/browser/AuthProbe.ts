import { usage } from '../errors.js';
import { cookieRestoreInfo, type CookieRestoreInfo } from './Cookies.js';
import { hostMatches, isHost, loadRecipes, recipeCovers, recipeFor, sitePackRecipes, type AuthMatcher, type AuthRecipe } from './authRecipes.js';

/**
 * auth_status (docs/auth-status.md): is this browser signed in to a site, judged the way the site judges it. A cookie's
 * name says little (GitHub keeps logged_in=yes long after user_session is gone), so a site with a recipe is asked once:
 * one GET with the site's own cookies, without redirects, matched against the recipe. Nothing runs in a page and no tab
 * is touched. Cookies the answer sets are written back to the browser, as if the browser had made the request, so a
 * site that rotates its session id on every request keeps its session.
 *
 * Results never hold a cookie value. Cookie names appear only for the session cookies a recipe declares (some names carry
 * a user id, e.g. wordpress_logged_in_<hash>); other sites get counts. The account name is extracted only for callers
 * that ask (account: true) and is never written to the ledger.
 */

export type AuthState = 'logged_in' | 'logged_out' | 'unknown' | 'skipped';
export type AuthConfidence = 'high' | 'medium' | 'low';
export type AuthMethod = 'probe:recipe' | 'probe:compare' | 'cookies';

export interface SessionInfo {
  /** A recipe's session cookie (its name only). */
  cookie?: string;
  /** Sites without a recipe: how many cookies there are, and how many look like a session. */
  cookies?: number;
  sessionLike?: number;
  kind?: 'persistent' | 'browser-session' | 'mixed';
  expiresAt?: string;
  expiresIn?: string;
  /** When the server ends the session is the server's business; a cookie's expiry is only its upper bound. */
  serverExpiry?: 'unknown';
  note?: string;
}

export interface SiteStatus {
  site: string;
  state: AuthState;
  confidence?: AuthConfidence;
  method?: AuthMethod;
  /** The recipe has not been checked against real accounts yet (built-in recipes until they are). */
  recipe?: 'unverified';
  session?: SessionInfo;
  /** Display name of the account, only with account: true. */
  account?: string;
  /** What was asked and answered, e.g. "GET /settings/profile → 200". Paths only: no query, no cookies. */
  evidence?: string;
  reason?: string;
  hint?: string;
  error?: string;
  /** Answered from the last 60 s (refresh: true asks again). */
  cached?: true;
}

export interface AuthStatusResult {
  checkedAt: string;
  /** Only on the first call after Waymark started: whether session cookies came back after the restart. */
  cookieRestore?: { restoredAt: string; snapshotAge?: string; restored: number; snapshot?: CookieRestoreInfo['snapshot']; rejectedCount?: number; rejected?: CookieRestoreInfo['rejected'] };
  sites: SiteStatus[];
  /** Recipes or configured sites that could not be used. */
  warnings?: string[];
}

export interface AuthCheckInput { sites?: string[]; mode?: 'probe' | 'cookies'; refresh?: boolean; account?: boolean }

/** A cookie as Playwright's BrowserContext reports it. */
export interface JarCookie { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite?: string }
export interface JarCookieInput { name: string; value: string; domain: string; path: string; expires: number; httpOnly: boolean; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None' }

/** The part of a Playwright BrowserContext the probe uses. */
export interface CookieJar {
  cookies(urls?: string | string[]): Promise<JarCookie[]>;
  addCookies(cookies: JarCookieInput[]): Promise<void>;
  clearCookies(options?: { name?: string | RegExp; domain?: string | RegExp; path?: string | RegExp }): Promise<void>;
}

export interface AuthProbeOptions {
  /** The browser's cookie store (a getter: the context is replaced after a reconnect). */
  jar: () => CookieJar;
  /** The owner's recipes (auth.recipes), checked here. */
  recipes?: unknown[];
  builtin?: AuthRecipe[];
  /** The owner's default sites (auth.sites). */
  sites?: string[];
  /** The browser's user agent, so a probe looks like the browser. */
  userAgent?: () => Promise<string | undefined>;
  /** Origins of tabs a person has taken over (a CAPTCHA being solved): their sites are skipped. */
  takeover?: () => Set<string>;
  /** Origins never probed (Waymark's own server). */
  refuseOrigins?: string[];
  persistSessionCookies?: boolean;
  restoreInfo?: () => CookieRestoreInfo | undefined;
  /** The way of the profile to the site (ownRequests). One of the two has to be there; no check goes any other way (#510). */
  fetch?: typeof fetch;
  /**
   * fetch() over the browser's network stack (the desktop app, src/app/netFetch.ts). Signed probes then pass
   * credentials: "include" and the session sends its own cookies and stores the ones the answer sets, redirects
   * included, as a tab would; Node's fetch would also miss the proxy the browser uses.
   */
  browserFetch?: typeof fetch;
  timeoutMs?: number;
  maxBodyBytes?: number;
  concurrency?: number;
  cacheMs?: number;
  maxSites?: number;
  now?: () => number;
}

export const AUTH_TIMEOUT_MS = 8000;
export const AUTH_MAX_BODY = 256 * 1024;
export const AUTH_CONCURRENCY = 4;
export const AUTH_CACHE_MS = 60000;
export const AUTH_MAX_SITES = 20;
const COMPARE_REDIRECTS = 5;
const MAX_COOKIE_SECONDS = 400 * 86400;

interface Target {
  /** Cache and de-duplication key. */
  key: string;
  /** How the site is reported: the recipe's site, or the host. */
  site: string;
  host: string;
  recipe?: AuthRecipe;
  /** A page to compare with and without cookies (sites without a recipe, given as an address). */
  url?: string;
}

interface Hop { url: string; status: number; location?: string }
interface Run { hops: Hop[]; status: number; finalUrl: string; location?: string; body: string; blocked: boolean; error?: string }

export class AuthProbe {
  private loaded!: { recipes: AuthRecipe[]; errors: string[]; generation: number };
  private cache = new Map<string, { at: number; status: SiteStatus; account?: string; accountChecked: boolean }>();
  private restoreReported = false;
  private now: () => number;
  private agent?: Promise<string | undefined>;

  constructor(private options: AuthProbeOptions) {
    this.reload();
    this.now = options.now ?? Date.now;
  }

  /** The recipes in force: re-read when a site pack from the plaza changed the built-in ones (#129). */
  get recipes(): AuthRecipe[] { return this.reload().recipes; }
  private get warnings(): string[] { return this.reload().errors; }
  private reload(): { recipes: AuthRecipe[]; errors: string[] } {
    const packs = sitePackRecipes();
    if (this.loaded?.generation === packs.generation) return this.loaded;
    if (this.loaded) this.cache.clear();
    this.loaded = { ...loadRecipes(this.options.recipes, this.options.builtin ?? packs.recipes), generation: packs.generation };
    return this.loaded;
  }

  async check(input: AuthCheckInput = {}): Promise<AuthStatusResult> {
    const mode = input.mode ?? 'probe';
    if (mode !== 'probe' && mode !== 'cookies') throw usage(`mode must be "probe" (ask each site) or "cookies" (look at cookies only, no requests), not ${JSON.stringify(mode)}`, { mode: 'probe' });
    const maxSites = this.options.maxSites ?? AUTH_MAX_SITES;
    if (input.sites !== undefined && !Array.isArray(input.sites)) throw usage('sites must be a list of sites or addresses, e.g. ["github.com", "https://intranet.example.com/me"]', { sites: ['github.com'] });
    if ((input.sites?.length ?? 0) > maxSites) throw usage(`auth_status checks at most ${maxSites} sites per call, as each has to answer; got ${input.sites!.length}. Pass the others in another call.`, { sites: input.sites!.slice(0, 3) });
    const warnings = [...this.warnings];
    const jar = this.options.jar();
    const all = await jar.cookies();
    let targets: Target[];
    if (input.sites?.length) targets = input.sites.map(site => this.target(String(site)));
    else {
      targets = this.recipes.filter(recipe => all.some(cookie => applies(cookie, [recipe.site, ...recipe.aliases ?? []]))).map(recipe => ({ key: `recipe:${recipe.site}`, site: recipe.site, host: recipe.site, recipe }));
      for (const site of this.options.sites ?? []) {
        try { targets.push(this.target(site)); } catch (error) { warnings.push(`auth.sites ${JSON.stringify(site)}: ${error instanceof Error ? error.message : error}`); }
      }
    }
    const seen = new Set<string>();
    targets = targets.filter(target => !seen.has(target.key) && Boolean(seen.add(target.key)));
    const takeover = this.options.takeover?.() ?? new Set<string>();
    const statuses = await pool(targets, this.options.concurrency ?? AUTH_CONCURRENCY, async target => {
      try { return await this.checkOne(target, mode, input, all, takeover); }
      catch (error) { return { site: target.site, state: 'unknown' as const, confidence: 'low' as const, error: plain(error) }; }
    });
    let result: AuthStatusResult = { checkedAt: new Date(this.now()).toISOString(), sites: statuses };
    const info = (this.options.restoreInfo ?? cookieRestoreInfo)();
    // Once after a start; again on every call while the browser refused cookies of the snapshot (#87).
    if (!this.restoreReported || info?.rejected?.length) {
      this.restoreReported = true;
      if (info) result.cookieRestore = {
        restoredAt: new Date(info.restoredAt).toISOString(), ...(info.savedAt ? { snapshotAge: span(info.restoredAt - info.savedAt) } : {}), restored: info.restored,
        ...(info.snapshot !== 'restored' ? { snapshot: info.snapshot } : {}),
        ...(info.rejected?.length ? { rejectedCount: info.rejected.length, rejected: info.rejected.slice(0, 20) } : {})
      };
      if (result.cookieRestore) result = reorder(result);
    }
    if (warnings.length) result.warnings = warnings;
    return result;
  }

  /** A site as the caller named it: a host (github.com) or an address (https://intranet.example.com/me). */
  target(raw: string): Target {
    const text = raw.trim();
    if (!text) throw usage('an empty site was given; name a host such as github.com or an address such as https://intranet.example.com/me', { sites: ['github.com'] });
    if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.includes('/') || /:\d+$/.test(text)) {
      let url: URL;
      try { url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`); } catch { throw usage(`${JSON.stringify(text.slice(0, 120))} is not a site or an address`, { sites: ['github.com'] }); }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw usage(`only http(s) sites can be checked, not ${url.protocol}`, { sites: ['github.com'] });
      if (url.username || url.password) throw usage('an address with a user name or password in it is not probed', { sites: ['https://example.com/account'] });
      const host = url.hostname.toLowerCase();
      const recipe = recipeFor(this.recipes, host);
      if (recipe) return { key: `recipe:${recipe.site}`, site: recipe.site, host, recipe };
      url.hash = '';
      return { key: `url:${url.href}`, site: url.host.toLowerCase(), host, url: url.href };
    }
    const host = text.toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!isHost(host)) throw usage(`${JSON.stringify(text.slice(0, 120))} is not a host name; pass a site such as github.com or an address such as https://intranet.example.com/me`, { sites: ['github.com'] });
    const recipe = recipeFor(this.recipes, host);
    if (recipe) return { key: `recipe:${recipe.site}`, site: recipe.site, host, recipe };
    return { key: `host:${host}`, site: host, host };
  }

  private async checkOne(target: Target, mode: 'probe' | 'cookies', input: AuthCheckInput, all: JarCookie[], takeover: Set<string>): Promise<SiteStatus> {
    const recipe = target.recipe;
    const probeUrl = recipe?.probe.url ?? target.url;
    const origin = probeUrl ? new URL(probeUrl).origin : undefined;
    if (origin && (this.options.refuseOrigins ?? []).includes(origin)) return { site: target.site, state: 'skipped', reason: 'waymark', hint: 'Waymark does not probe its own server.' };
    for (const held of takeover) {
      let host = '';
      try { host = new URL(held).hostname; } catch { continue; }
      if (recipe ? recipeCovers(recipe, host) : hostMatches(host, target.host)) return { site: target.site, state: 'skipped', reason: 'human_takeover', hint: 'A person is working in a tab of this site (a CAPTCHA); ask again when the challenge is done.' };
    }
    const names = recipe ? [recipe.site, ...recipe.aliases ?? []] : [target.host];
    const cookies = all.filter(cookie => applies(cookie, names));
    const session = this.describe(recipe, cookies);
    if (mode === 'cookies') return this.offline(target, cookies, session);
    if (!probeUrl) return {
      site: target.site, state: 'unknown', confidence: 'low', method: 'cookies', ...(session ? { session } : {}),
      hint: `No recipe for this site. Pass sites:["https://${target.host}/<a page only signed-in users see>"], or add auth.recipes.`
    };
    if (!input.refresh) {
      const cached = this.cache.get(target.key);
      if (cached && this.now() - cached.at < (this.options.cacheMs ?? AUTH_CACHE_MS) && (!input.account || cached.accountChecked)) {
        return { ...cached.status, ...(input.account && cached.account ? { account: cached.account } : {}), cached: true };
      }
    }
    const sendable = await this.options.jar().cookies([probeUrl]);
    if (!sendable.length) {
      // Nothing to send: the site cannot know this browser, and asking would only cost a request.
      return { site: target.site, state: 'logged_out', confidence: recipe ? 'high' : 'medium', method: 'cookies', evidence: 'no cookies for this site' };
    }
    const signal = AbortSignal.timeout(this.options.timeoutMs ?? AUTH_TIMEOUT_MS);
    const outcome = recipe ? await this.probeRecipe(target, recipe, cookies, session, Boolean(input.account), signal) : await this.probeCompare(target, probeUrl, session, signal);
    if (outcome.status.state === 'logged_in' || outcome.status.state === 'logged_out') {
      this.cache.set(target.key, { at: this.now(), status: outcome.status, account: outcome.account, accountChecked: outcome.accountChecked });
    }
    return { ...outcome.status, ...(input.account && outcome.account ? { account: outcome.account } : {}) };
  }

  private async probeRecipe(target: Target, recipe: AuthRecipe, cookies: JarCookie[], session: SessionInfo | undefined, wantAccount: boolean, signal: AbortSignal): Promise<{ status: SiteStatus; account?: string; accountChecked: boolean }> {
    const matchers = [...list(recipe.probe.loggedIn), ...list(recipe.probe.loggedOut)];
    const extract = wantAccount && Boolean(recipe.account);
    const needsBody = extract || matchers.some(m => m.bodyIncludes !== undefined || m.bodyExcludes !== undefined || m.bodyMatches !== undefined);
    const run = await this.request(recipe.probe.url, { cookies: true, follow: recipe.probe.follow ?? 0, body: needsBody, signal });
    const base = { site: target.site, method: 'probe:recipe' as const, ...(recipe.verified === false ? { recipe: 'unverified' as const } : {}) };
    if (run.error) return { status: { ...base, state: 'unknown', confidence: 'low', evidence: trace(run), error: run.error }, accountChecked: false };
    if (run.blocked) return { status: { ...base, state: 'unknown', confidence: 'low', evidence: `${trace(run)} (bot check)`, hint: 'The site answered with a bot check instead of the page; open the site in a tab to see whether you are signed in.' }, accountChecked: false };
    const signedIn = list(recipe.probe.loggedIn).some(m => matches(m, run));
    const signedOut = list(recipe.probe.loggedOut).some(m => matches(m, run));
    const state: AuthState = signedIn && !signedOut ? 'logged_in' : signedOut && !signedIn ? 'logged_out' : 'unknown';
    let confidence: AuthConfidence = state === 'unknown' ? 'low' : recipe.verified === false ? 'medium' : 'high';
    let evidence = trace(run);
    if (signedIn && signedOut) evidence += ' (matches both loggedIn and loggedOut; check the recipe)';
    else if (state === 'unknown') evidence += ' (matches neither loggedIn nor loggedOut; check the recipe)';
    if (state === 'logged_in' && recipe.sessionCookies?.length && !cookies.some(cookie => recipe.sessionCookies!.includes(cookie.name))) {
      confidence = 'medium';
      evidence += `; none of the recipe's session cookies (${recipe.sessionCookies.join(', ')}) is set`;
    }
    const account = state === 'logged_in' && extract ? extractAccount(recipe, run.body) : undefined;
    return { status: { ...base, state, confidence, ...(state === 'logged_in' && session ? { session } : {}), evidence }, account, accountChecked: extract || !recipe.account };
  }

  /** A site without a recipe, at an address the caller chose: the same GET with and without cookies, compared. */
  private async probeCompare(target: Target, url: string, session: SessionInfo | undefined, signal: AbortSignal): Promise<{ status: SiteStatus; account?: string; accountChecked: boolean }> {
    const signed = await this.request(url, { cookies: true, follow: COMPARE_REDIRECTS, body: true, signal });
    const base = { site: target.site, method: 'probe:compare' as const };
    if (signed.error) return { status: { ...base, state: 'unknown', confidence: 'low', evidence: trace(signed), error: signed.error }, accountChecked: true };
    if (signed.blocked) return { status: { ...base, state: 'unknown', confidence: 'low', evidence: `${trace(signed)} (bot check)` }, accountChecked: true };
    const anonymous = await this.request(url, { cookies: false, follow: COMPARE_REDIRECTS, body: true, signal });
    const evidence = `with cookies ${trace(signed)}; without ${anonymous.error ? `→ ${anonymous.error}` : trace(anonymous).replace(/^GET \S+ /, '')}`;
    const denied = (status: number) => status === 401 || status === 403;
    const signedLogin = looksLikeSignIn(signed.finalUrl);
    const anonymousLogin = !anonymous.error && looksLikeSignIn(anonymous.finalUrl);
    const signedPassword = hasPasswordField(signed.body);
    const anonymousPassword = !anonymous.error && hasPasswordField(anonymous.body);
    let state: AuthState = 'unknown';
    let confidence: AuthConfidence = 'low';
    let why = signed.finalUrl === anonymous.finalUrl ? 'the page looks the same with and without cookies' : 'the pages differ, but neither asks to sign in';
    if (signedLogin) { state = 'logged_out'; confidence = 'medium'; why = 'with cookies it ends on a sign-in page'; }
    else if (denied(signed.status) && !anonymous.error && denied(anonymous.status)) { why = 'refused with and without cookies'; }
    else if (denied(signed.status)) { state = 'logged_out'; why = 'refused with cookies'; }
    else if (anonymousLogin || (!anonymous.error && denied(anonymous.status))) { state = 'logged_in'; confidence = 'medium'; why = 'only without cookies it asks to sign in'; }
    else if (anonymousPassword && !signedPassword) { state = 'logged_in'; confidence = 'medium'; why = 'only without cookies the page has a password field'; }
    else if (signedPassword) { state = 'logged_out'; why = 'the page has a password field'; }
    return { status: { ...base, state, confidence, ...(state !== 'logged_out' && session ? { session } : {}), evidence: `${evidence} (${why})` }, accountChecked: true };
  }

  /** mode "cookies": what the cookies alone say, without asking the site. */
  private offline(target: Target, cookies: JarCookie[], session: SessionInfo | undefined): SiteStatus {
    const base = { site: target.site, method: 'cookies' as const, ...(target.recipe?.verified === false ? { recipe: 'unverified' as const } : {}) };
    if (!cookies.length) return { ...base, state: 'logged_out', confidence: target.recipe ? 'high' : 'medium', evidence: 'no cookies for this site' };
    const names = target.recipe?.sessionCookies ?? [];
    if (target.recipe && names.length) {
      if (session?.cookie) return { ...base, state: 'logged_in', confidence: 'low', session, evidence: `${session.cookie} cookie set${session.expiresIn ? ` (expires in ${session.expiresIn})` : ''}; not checked with the site` };
      return { ...base, state: 'logged_out', confidence: 'medium', evidence: `no ${names.join(' or ')} cookie` };
    }
    return { ...base, state: 'unknown', confidence: 'low', ...(session ? { session } : {}), evidence: `${cookies.length} cookie${cookies.length === 1 ? '' : 's'}, not checked with the site`, ...(target.recipe ? {} : { hint: 'Without a recipe, cookies cannot tell; probe mode with an address (sites:["https://.../account"]) asks the site.' }) };
  }

  /** Cookie metadata, never values: a recipe's session cookie by name, otherwise counts. */
  private describe(recipe: AuthRecipe | undefined, cookies: JarCookie[]): SessionInfo | undefined {
    const now = this.now();
    const sessionNote = this.options.persistSessionCookies === false ? 'a browser-session cookie: it ends when Waymark closes' : 'kept across restarts by Waymark (persistSessionCookies); the server may end it earlier';
    if (recipe?.sessionCookies?.length) {
      const cookie = recipe.sessionCookies.map(name => cookies.find(item => item.name === name)).find(Boolean);
      if (!cookie) return undefined;
      if (cookie.expires === -1 || cookie.expires === 0) return { cookie: cookie.name, kind: 'browser-session', serverExpiry: 'unknown', note: sessionNote };
      return { cookie: cookie.name, kind: 'persistent', expiresAt: new Date(cookie.expires * 1000).toISOString(), expiresIn: span(cookie.expires * 1000 - now), serverExpiry: 'unknown' };
    }
    if (!cookies.length) return undefined;
    const like = cookies.filter(looksLikeSession);
    const sessions = like.filter(cookie => cookie.expires === -1 || cookie.expires === 0).length;
    const kind = !like.length ? undefined : sessions === like.length ? 'browser-session' : sessions === 0 ? 'persistent' : 'mixed';
    return { cookies: cookies.length, sessionLike: like.length, ...(kind ? { kind } : {}), ...(kind && kind !== 'persistent' ? { note: sessionNote } : {}) };
  }

  /**
   * One GET (and the redirects it may follow), each hop with the cookies the browser would send there; Set-Cookie is
   * written back on the signed request. The body is read only when needed and never past maxBodyBytes.
   */
  private async request(start: string, options: { cookies: boolean; follow: number; body: boolean; signal: AbortSignal }): Promise<Run> {
    const browser = this.options.browserFetch;
    const fetcher = browser ?? this.options.fetch;
    if (!fetcher) throw new Error('A sign-in check needs the way of its profile to the site');
    const hops: Hop[] = [];
    let url = start;
    let response: Response | undefined;
    const userAgent = await this.userAgent();
    try {
      for (let hop = 0; ; hop++) {
        const jar = this.options.jar();
        const cookie = options.cookies && !browser ? (await jar.cookies([url])).map(item => `${item.name}=${item.value}`).join('; ') : '';
        response = await fetcher(url, {
          method: 'GET', redirect: 'manual', signal: options.signal, ...(browser ? { credentials: options.cookies ? 'include' as const : 'omit' as const } : {}),
          // Like the download tool: the browser's user agent and the cookies it would send; no Referer, as for an address
          // typed into the address bar. (Node's fetch sets its own sec-fetch-* headers; imitating a navigation there would
          // only make them disagree.)
          headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', ...(userAgent ? { 'user-agent': userAgent } : {}), ...(cookie ? { cookie } : {}) }
        });
        if (options.cookies && !browser) await this.writeBack(response.headers, url);
        const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') ?? undefined : undefined;
        const resolved = location ? safeResolve(location, url) : undefined;
        hops.push({ url, status: response.status, location: resolved });
        if (resolved && hop < options.follow && /^https?:/.test(resolved) && !(this.options.refuseOrigins ?? []).includes(new URL(resolved).origin)) {
          await response.body?.cancel().catch(() => undefined);
          url = resolved;
          continue;
        }
        break;
      }
      const status = response.status;
      const sniff = options.body || status >= 400 || response.headers.get('cf-mitigated') !== null;
      const body = sniff ? await readLimited(response, this.options.maxBodyBytes ?? AUTH_MAX_BODY) : (await response.body?.cancel().catch(() => undefined), '');
      const last = hops[hops.length - 1];
      return { hops, status, finalUrl: url, location: last.location, body, blocked: botCheck(response, body) };
    } catch (error) {
      await response?.body?.cancel().catch(() => undefined);
      const timedOut = options.signal.aborted;
      const limit = this.options.timeoutMs ?? AUTH_TIMEOUT_MS;
      const message = timedOut ? `timed out after ${limit >= 1000 ? `${Math.round(limit / 1000)} s` : `${limit} ms`}` : plain(error);
      if (!hops.length || hops[hops.length - 1].url !== url) hops.push({ url, status: 0 });
      return { hops, status: 0, finalUrl: url, body: '', blocked: false, error: message };
    }
  }

  /** Cookies the site set in its answer go into the browser's store, as if the browser had made the request. */
  private async writeBack(headers: Headers, url: string): Promise<void> {
    const lines = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    if (!lines.length) return;
    const jar = this.options.jar();
    const set: JarCookieInput[] = [];
    for (const line of lines) {
      const parsed = parseSetCookie(line, url, this.now());
      if (!parsed) continue;
      if (parsed.kind === 'set') set.push(parsed.cookie);
      else await jar.clearCookies({ name: parsed.name, domain: parsed.domain, path: parsed.path }).catch(() => undefined);
    }
    if (set.length) await jar.addCookies(set).catch(() => undefined);
  }

  private async userAgent(): Promise<string | undefined> {
    this.agent ??= (this.options.userAgent?.() ?? Promise.resolve(undefined)).catch(() => undefined);
    return await this.agent;
  }
}

/** The result with checkedAt and cookieRestore first, as callers read it. */
function reorder(result: AuthStatusResult): AuthStatusResult {
  const { checkedAt, cookieRestore, sites, warnings } = result;
  return { checkedAt, ...(cookieRestore ? { cookieRestore } : {}), sites, ...(warnings ? { warnings } : {}) };
}

function list<T>(value: T | T[]): T[] { return Array.isArray(value) ? value : [value]; }

function plain(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : '';
  return `${message}${cause}`.split('\n')[0].slice(0, 200);
}

/** A cookie that the site (or one of its subdomains, or a parent domain) would see. */
function applies(cookie: { domain: string }, sites: string[]): boolean {
  return sites.some(site => hostMatches(cookie.domain, site) || hostMatches(site, cookie.domain));
}

const SESSION_NAME = /sess|sid|auth|token|jwt|login|logged|remember|user|account|identity/i;
function looksLikeSession(cookie: JarCookie): boolean { return cookie.httpOnly && SESSION_NAME.test(cookie.name); }

/** 13d, 5h, 40m, 20s; "expired" for a time in the past. */
export function span(ms: number): string {
  if (!Number.isFinite(ms)) return 'unknown';
  if (ms < 0) return 'expired';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 48 * 3600) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function safeResolve(location: string, base: string): string | undefined { try { return new URL(location, base).href; } catch { return undefined; } }

/** How an address is shown in evidence: its path on the same site, host and path elsewhere; never the query. */
function label(url: string, from: string): string {
  try {
    const target = new URL(url);
    const origin = new URL(from).origin;
    return target.origin === origin ? target.pathname : `${target.host}${target.pathname === '/' ? '/' : target.pathname}`;
  } catch { return '?'; }
}

/** "GET /home → 302 /i/flow/login", "GET / → 302 /a → 200". */
function trace(run: Run): string {
  const first = run.hops[0];
  if (!first) return 'GET ?';
  let text = `GET ${label(first.url, first.url)}`;
  for (const hop of run.hops) {
    if (!hop.status) { text += ` → ${run.error ?? 'no answer'}`; break; }
    text += ` → ${hop.status}${hop.location ? ` ${label(hop.location, hop.url)}` : ''}`;
  }
  return text;
}

function matches(matcher: AuthMatcher, run: Run): boolean {
  if (matcher.status !== undefined && !list(matcher.status).includes(run.status)) return false;
  if (matcher.redirectTo !== undefined) {
    if (!run.location) return false;
    if (matcher.redirectTo.startsWith('/')) { try { if (!new URL(run.location).pathname.startsWith(matcher.redirectTo)) return false; } catch { return false; } }
    else if (!run.location.startsWith(matcher.redirectTo)) return false;
  }
  if (matcher.urlIncludes !== undefined && !run.finalUrl.includes(matcher.urlIncludes)) return false;
  if (matcher.bodyIncludes !== undefined && !run.body.includes(matcher.bodyIncludes)) return false;
  if (matcher.bodyExcludes !== undefined && run.body.includes(matcher.bodyExcludes)) return false;
  if (matcher.bodyMatches !== undefined && !new RegExp(matcher.bodyMatches, 'i').test(run.body)) return false;
  return true;
}

/** A bot wall (Cloudflare and similar) instead of the page: no conclusion can be drawn from it. */
function botCheck(response: Response, body: string): boolean {
  if (response.headers.get('cf-mitigated') === 'challenge') return true;
  return [403, 429, 503].includes(response.status) && /challenge-platform|cf-chl|_cf_chl_opt|Just a moment\.\.\.|captcha|px-captcha|perimeterx/i.test(body);
}

const SIGN_IN_PATH = /(^|\/)(log-?in|sign-?in|sign_in|logon|auth|sso|cas|oauth2?|authorize|session\/new|servicelogin|v3\/signin|i\/flow\/login)(\/|$|\.)/i;
export function looksLikeSignIn(url: string): boolean { try { return SIGN_IN_PATH.test(new URL(url).pathname); } catch { return false; } }
function hasPasswordField(body: string): boolean { return /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(body); }

function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|#x27|apos);/g, (_all, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'", apos: "'" } as Record<string, string>)[name] ?? _all);
}

export function extractAccount(recipe: AuthRecipe, body: string): string | undefined {
  let found: string | undefined;
  if (recipe.account?.meta) {
    const name = recipe.account.meta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const tag of body.match(/<meta\b[^>]*>/gi) ?? []) {
      if (!new RegExp(`\\bname\\s*=\\s*["']?${name}["'\\s>/]`, 'i').test(tag)) continue;
      const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      found = content ? content[1] ?? content[2] ?? content[3] : undefined;
      break;
    }
  }
  if (!found && recipe.account?.regex) found = new RegExp(recipe.account.regex, 'i').exec(body)?.[1];
  const value = found ? decodeEntities(found).trim().slice(0, 80) : '';
  return value || undefined;
}

async function readLimited(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  let finished = false;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) { finished = true; break; }
    chunks.push(value);
    size += value.byteLength;
  }
  if (!finished) await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).subarray(0, max).toString('utf8');
}

export type ParsedSetCookie = { kind: 'set'; cookie: JarCookieInput } | { kind: 'delete'; name: string; domain: string; path: string };

function isIp(host: string): boolean { return /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':'); }
function isLocal(host: string): boolean { return host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '[::1]' || host === '::1'; }

/**
 * A Set-Cookie line as a browser would store it (RFC 6265bis, the parts that matter here): a Domain that does not
 * cover the host, a Secure cookie from plain http, __Host-/__Secure- prefixes not honoured and SameSite=None without
 * Secure are refused; an expiry in the past deletes the cookie. Undefined means: ignore the line.
 */
export function parseSetCookie(line: string, requestUrl: string, now = Date.now()): ParsedSetCookie | undefined {
  let url: URL;
  try { url = new URL(requestUrl); } catch { return undefined; }
  const host = url.hostname.toLowerCase();
  const [pair, ...attributes] = line.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return undefined;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!name || /[\s;=\u0000-\u001f\u007f]/.test(name)) return undefined;
  let domain: string | undefined;
  let path: string | undefined;
  let expires: number | undefined;
  let maxAge: number | undefined;
  let secure = false;
  let httpOnly = false;
  let sameSite: JarCookieInput['sameSite'] | undefined;
  for (const attribute of attributes) {
    const at = attribute.indexOf('=');
    const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const raw = at < 0 ? '' : attribute.slice(at + 1).trim();
    if (key === 'expires') { const time = Date.parse(raw); if (!Number.isNaN(time)) expires = time / 1000; }
    else if (key === 'max-age') { if (/^-?\d+$/.test(raw)) maxAge = Number(raw); }
    else if (key === 'domain') { const d = raw.replace(/^\./, '').toLowerCase(); if (d) domain = d; }
    else if (key === 'path') { if (raw.startsWith('/')) path = raw; }
    else if (key === 'secure') secure = true;
    else if (key === 'httponly') httpOnly = true;
    else if (key === 'samesite') { const v = raw.toLowerCase(); sameSite = v === 'strict' ? 'Strict' : v === 'none' ? 'None' : v === 'lax' ? 'Lax' : undefined; }
  }
  if (domain !== undefined) {
    if (!hostMatches(host, domain)) return undefined;
    if (isIp(host) && domain !== host) return undefined;
    if (!domain.includes('.') && domain !== 'localhost') return undefined;
  }
  if (secure && url.protocol !== 'https:' && !isLocal(host)) return undefined;
  if (name.startsWith('__Secure-') && !secure) return undefined;
  if (name.startsWith('__Host-') && (!secure || domain !== undefined || (path ?? '') !== '/')) return undefined;
  if (sameSite === 'None' && !secure) return undefined;
  if (!path) {
    const dir = url.pathname.lastIndexOf('/');
    path = dir <= 0 ? '/' : url.pathname.slice(0, dir);
  }
  const cookieDomain = domain !== undefined ? `.${domain}` : host;
  const nowSeconds = now / 1000;
  const expiry = maxAge !== undefined ? nowSeconds + maxAge : expires;
  if (expiry !== undefined && expiry <= nowSeconds) return { kind: 'delete', name, domain: cookieDomain, path };
  return {
    kind: 'set',
    cookie: { name, value, domain: cookieDomain, path, expires: expiry === undefined ? -1 : Math.floor(Math.min(expiry, nowSeconds + MAX_COOKIE_SECONDS)), httpOnly, secure, sameSite: sameSite ?? 'Lax' }
  };
}

async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]); }
  }));
  return results;
}
