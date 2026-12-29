import type { Frame, Page, Response } from 'playwright-core';
import { SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import { egressHealthSettings } from '../../core/networkSettings.js';
import { WaymarkError } from '../../errors.js';
import type { AppConfig } from '../../types.js';
import type { CadencePlan, ReadOutcomeKind } from '../../core/readTypes.js';
import type { ProbeTarget } from './egressProbe.js';
import { EgressHealthLedger, egressIdentityFor, type EgressIdentity } from './EgressHealthLedger.js';
import { openExits, type ExitBook } from './exits.js';
import { siteOfUrl } from './place.js';
import { classifyNavigationFailure, navFailureFields, navFailureOf, tagNavFailure, type TypedNavFailure } from './navError.js';

/**
 * Where navigation meets the egress ledger (issue #9): fail fast on a degraded egress, measure time to commit, record
 * every real navigation with its typed outcome, and remember per tab what was asked for and what came back, which the
 * typed read (issue #13) uses. Everything is derived from the route the configuration gives and the protocol facts of
 * the navigation; nothing here knows about any site.
 */
export interface NavigationMemory {
  lastRequestedUrl: Map<number, string>;
  lastNavStatus: Map<number, number>;
  lastNavFailure: Map<number, TypedNavFailure>;
  readonly disconnects?: number;
}

export interface EgressNavigationDeps {
  config: AppConfig;
  audit?: { record(event: { actor?: Actor; action: string; status: 'info' | 'warning'; detail: Record<string, unknown> }): unknown };
  poolNode(profile: string): string | undefined;
  healthNode?(profile: string): string | undefined;
  poolEndpoint?(profile: string): Promise<number>;
  sessionFetch?(profile: string): typeof fetch | undefined;
  rotate?(profile: string): Promise<boolean>;
}

/** Watches the main document's response during one navigation: whether it committed, its status and when. */
function watchMainDocument(page: Page) {
  const seen: { committed: boolean; status?: number; at?: number; errorPage?: boolean; retryAfterMs?: number } = { committed: false };
  if (typeof (page as { on?: unknown }).on !== 'function') return { seen, stop: () => undefined };
  const onResponse = (response: Response) => {
    try {
      if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
      const status = response.status();
      if (status >= 300 && status < 400) return;
      Object.assign(seen, { committed: true, status, at: Date.now(), retryAfterMs: retryAfter(response.headers?.()?.['retry-after']) });
    } catch { /* the frame went away */ }
  };
  const onFrame = (frame: Frame) => {
    if (frame === page.mainFrame() && /^(chrome-error:|about:neterror)/.test(frame.url())) seen.errorPage = true;
  };
  page.on('response', onResponse);
  page.on('framenavigated', onFrame);
  return { seen, stop: () => { page.off('response', onResponse); page.off('framenavigated', onFrame); } };
}

/** Retry-After in ms: seconds, or a date (RFC 9110, 10.2.3). Anything else says nothing. */
export function retryAfter(value: string | undefined, now = Date.now()): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : /^[A-Z][a-z]{2}/.test(text) ? Date.parse(text) - now : NaN;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

const originOf = (url: string) => { try { return `${new URL(url).origin}/`; } catch { return undefined; } };

export class EgressNavigation {
  readonly ledger: EgressHealthLedger;
  readonly exits: ExitBook;

  constructor(private readonly deps: EgressNavigationDeps, private readonly memory: NavigationMemory) {
    const options = deps.config.network?.egressHealth ?? egressHealthSettings(undefined);
    this.exits = openExits(deps.config, deps.poolNode);
    this.exits.onRefused = service => { deps.audit?.record({ actor: SYSTEM_ACTOR, action: 'egress.place_refused', status: 'info', detail: { service } }); };
    this.ledger = new EgressHealthLedger(options, {
      audit: deps.audit,
      probeTarget: egress => this.probeTargets(egress),
      rotate: deps.rotate ? profile => deps.rotate!(profile) : undefined,
      rotationAllowed: profile => {
        const declared = deps.config.profiles?.[profile];
        return declared?.rotateEgressOnDegraded === true && declared.cookies?.anonymous === true;
      }
    });
  }

  identity(profile: string, url: string): EgressIdentity | undefined {
    try { return egressIdentityFor(this.deps.config, profile, url, this.deps.healthNode?.(profile) ?? this.deps.poolNode(profile), this.exits.seal); } catch { return undefined; }
  }

  /** Throws EGRESS_DEGRADED (in well under a millisecond) when the egress this navigation would use is degraded. */
  assert(profile: string, url: string): void {
    const identity = this.identity(profile, url);
    if (!identity) return;
    this.ledger.noteEgress(profile, identity);
    this.ledger.assertHealthy(profile, identity.key);
  }

  /** The path a visit takes, for whoever counts visits. An address that names no route has none. */
  private exitOf(profile: string, url: string): string | undefined {
    try { return /^https?:/i.test(url) ? this.exits.keyOf(profile, url) : undefined; } catch { return undefined; }
  }

  /** What a typed read found, for the health of the path and for the pace of the site. */
  noteRead(profile: string, site: string, url: string, outcome: ReadOutcomeKind): void {
    this.ledger.recordReadOutcome(profile, site, outcome);
    const exit = this.exitOf(profile, url);
    if (exit !== undefined) this.ledger.visits?.found(profile, url, exit, outcome);
  }

  /** The site and a name for the exit, for the reading cadence. */
  placeOf(profile: string, url: string): { site?: string; exit?: string } {
    const exit = this.exitOf(profile, url);
    return exit === undefined ? {} : { site: siteOfUrl(url), exit: this.exits.idOf(exit) };
  }

  paced(profile: string, url: string, plan: CadencePlan): CadencePlan {
    const exit = this.exitOf(profile, url);
    return exit === undefined ? plan : this.ledger.visits?.paced(profile, url, exit, plan) ?? plan;
  }

  /** Run one navigation (`work`) through the ledger. Errors are rethrown unchanged, tagged with their typed failure. */
  async run<T>(page: Page, pageId: number | undefined, url: string, profile: string, work: () => Promise<T>): Promise<T> {
    const { visits } = this.ledger, exit = visits && this.exitOf(profile, url);
    if (exit !== undefined) visits!.allow(profile, url, exit);
    const watch = watchMainDocument(page), at = Date.now();
    try { return await this.navigated(page, pageId, url, profile, watch, work); }
    finally {
      watch.stop();
      // Only a visit the site heard of: a path that failed says nothing about its load.
      const { committed, status, retryAfterMs } = watch.seen;
      if (exit !== undefined && committed) visits!.visited({ profile, url, exit, at, ended: Date.now(), httpStatus: status, retryAfterMs });
    }
  }

  private async navigated<T>(page: Page, pageId: number | undefined, url: string, profile: string, watch: ReturnType<typeof watchMainDocument>, work: () => Promise<T>): Promise<T> {
    const identity = this.identity(profile, url);
    const shown = pageId === undefined ? undefined : this.recall(pageId);
    if (pageId !== undefined) {
      this.memory.lastRequestedUrl.set(pageId, url);
      this.memory.lastNavStatus.delete(pageId);
      this.memory.lastNavFailure.delete(pageId);
    }
    if (identity) { this.ledger.noteEgress(profile, identity); this.ledger.assertHealthy(profile, identity.key); }
    const started = Date.now(), site = originOf(url), startEpoch = this.memory.disconnects ?? 0;
    let result: T;
    try { result = await work(); }
    catch (error) {
      if (error instanceof WaymarkError && !navFailureOf(error)) throw error;
      const failure = classifyNavigationFailure(error, { committed: watch.seen.committed, viaProxy: identity?.viaProxy, httpStatus: watch.seen.status });
      // A failed request can reject before Chromium commits its error document. Wait for
      // this navigation's event (not the previous error URL) before releasing the gate.
      if (!watch.seen.committed && !watch.seen.errorPage && failure.layer !== 'page' && typeof page.waitForEvent === 'function') {
        await page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame(), timeout: 1000 }).catch(() => undefined);
      }
      tagNavFailure(error, failure);
      if (pageId !== undefined) {
        this.memory.lastNavFailure.set(pageId, failure);
        if (watch.seen.status !== undefined) this.memory.lastNavStatus.set(pageId, watch.seen.status);
      }
      if (identity && (this.memory.disconnects ?? 0) === startEpoch) this.ledger.recordNavigation(profile, identity.key, { ok: false, failure, site });
      throw error;
    } finally { watch.stop(); }
    const candidate = result as unknown as { response?: Response | null; status?: () => number; outcome?: string; slowResources?: Array<{ host?: string }> } | undefined;
    const resp = candidate && typeof candidate === 'object' && 'response' in candidate ? candidate.response : (candidate && typeof candidate.status === 'function' ? candidate as unknown as Response : undefined);
    const status = watch.seen.status ?? (resp && typeof resp.status === 'function' ? resp.status() : undefined);
    // A download left the tab on the page it had: what is known about that page stays (#84).
    if (candidate?.outcome === 'download') shown?.();
    else if (pageId !== undefined && status !== undefined) this.memory.lastNavStatus.set(pageId, status);
    if (!identity) return result;
    const commitMs = (watch.seen.at ?? Date.now()) - started;
    const partial = candidate && typeof candidate === 'object' && candidate.outcome === 'partial';
    const slowResourceHosts = partial && Array.isArray(candidate.slowResources)
      ? [...new Set(candidate.slowResources.map(r => r.host).filter((h): h is string => Boolean(h)))]
      : undefined;
    if (status !== undefined && status >= 400) {
      // page.goto resolves on 404/503: the site answered, so the egress carried the request.
      this.ledger.recordNavigation(profile, identity.key, { ok: false, commitMs, site, failure: classifyNavigationFailure(undefined, { httpStatus: status, committed: true, viaProxy: identity.viaProxy }) });
    } else {
      this.ledger.recordNavigation(profile, identity.key, { ok: true, ...(partial ? { partial: true } : {}), ...(slowResourceHosts?.length ? { slowResourceHosts } : {}), commitMs, site });
    }
    return result;
  }

  /** Remember what a tab shows now; the returned function puts it back. */
  private recall(pageId: number): () => void {
    const put = <T>(map: Map<number, T>) => {
      const value = map.get(pageId);
      return () => { if (value === undefined) map.delete(pageId); else map.set(pageId, value); };
    };
    const restore = [put(this.memory.lastRequestedUrl), put(this.memory.lastNavStatus), put(this.memory.lastNavFailure)];
    return () => { for (const back of restore) back(); };
  }

  /** What the last navigation of a tab left for the ledger entry of `navigate`. */
  detailFor(pageId: number): Record<string, unknown> | undefined {
    const failure = this.memory.lastNavFailure.get(pageId), status = this.memory.lastNavStatus.get(pageId);
    if (failure) return navFailureFields(failure);
    return status !== undefined ? { httpStatus: status } : undefined;
  }

  /**
   * The error to throw for a failed navigation: `built` (or `raw` itself) as NAVIGATION_FAILED / TIMEOUT with the typed
   * failure the navigation tagged on `raw`. An error the navigation did not classify is returned unchanged.
   */
  typedError(raw: unknown, pageId: number, built?: WaymarkError): unknown {
    const failure = navFailureOf(raw);
    const base = built ?? raw;
    if (!failure) return base;
    const fields = navFailureFields(failure);
    if (base instanceof WaymarkError) return new WaymarkError(base.code, base.message, { ...base.data, ...fields });
    const timeout = base instanceof Error && base.name === 'TimeoutError';
    return new WaymarkError(timeout ? 'TIMEOUT' : 'NAVIGATION_FAILED', base instanceof Error ? base.message : String(base), { page: pageId, ...fields });
  }

  private async probeTargets(egress: { key: string; server: EgressIdentity['server']; profiles: string[]; sites: string[] }): Promise<ProbeTarget[] | undefined> {
    const options = this.ledger.options;
    const urls = options.probeUrl ? [options.probeUrl] : egress.sites;
    if (!urls.length) return undefined;
    // Of the profiles that were on this node, one that still is: another would ask about its own, or be woken for it.
    const profile = egress.server.kind === 'pool' ? egress.profiles.find(name => `pool:${this.deps.healthNode?.(name) ?? this.deps.poolNode(name)}` === egress.key) : egress.profiles[0];
    if (egress.server.kind === 'pool' && !profile) return undefined;
    const fetch = profile ? this.deps.sessionFetch?.(profile) : undefined;
    if (fetch) return urls.map(url => ({ url, timeoutMs: options.probeTimeoutMs, fetch }));
    let proxy: ProbeTarget['proxy'];
    if (egress.server.kind === 'proxy') proxy = egress.server;
    else if (egress.server.kind === 'pool' && profile && this.deps.poolEndpoint) {
      proxy = { kind: 'proxy', scheme: 'http', host: '127.0.0.1', port: await this.deps.poolEndpoint(profile) };
    }
    return proxy ? urls.map(url => ({ url, timeoutMs: options.probeTimeoutMs, proxy })) : undefined;
  }

  close(): void { this.ledger.close(); }
}
