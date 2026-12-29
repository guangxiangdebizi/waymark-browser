import { DEFAULT_EGRESS_HEALTH, type EgressHealthOptions } from '../../core/networkSettings.js';
import { READ_OUTCOMES, type CadencePlan, type ReadOutcomeKind } from '../../core/readTypes.js';
import { WaymarkError } from '../../errors.js';
import { routeFor, type ProxyServer } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { probeEgressPath, type ProbeResult, type ProbeTarget } from './egressProbe.js';
import type { NavFailureLayer, TypedNavFailure } from './navError.js';

/**
 * Per-egress health ledger and half-open circuit breaker (issue #9).
 *
 * An egress is the path a profile leaves through, named by what the configuration says about it: a proxy address
 * (with a seal of its login, which cannot be read from it), a pool node, `direct` or `system`. The ledger keeps a sliding window of real
 * navigations per egress and per profile. Only failures whose protocol code implicates the path (egressSuspect) count
 * against the egress; any HTTP answer from a site, and a timeout after the document committed, prove it works.
 *
 * The breaker guards proxied egresses only (a proxy or pool node): those can fail independently of the sites behind
 * them and can be probed on their own. A direct connection that fails is reported, but one dead site never blocks all.
 * closed -> open when the failures trip it; open -> half_open while a probe or a trial navigation runs; back to
 * closed on any proof the path works, back to open (with a fresh retryAfter) on failure. Whatever the probes say, a page
 * may try again once in a while.
 */
export type CircuitState = 'closed' | 'open' | 'half_open';
export interface NavigationSample { ok: boolean; partial?: boolean; slowResourceHosts?: string[]; commitMs?: number; failure?: TypedNavFailure; site?: string }
export interface EgressIdentity { key: string; server: ProxyServer; viaProxy: boolean }

/** One page the browser asked a site for, as schedules and agents are paced by (#135). `exit` is the path it took. */
export interface PageVisit { profile: string; url: string; exit: string; at: number; ended: number; httpStatus?: number; retryAfterMs?: number }
/** Who counts visits. The ledger here knows whether a path works; whether a site has had enough is for this one to say. */
export interface VisitWatch {
  visited(visit: PageVisit): void;
  /** What a read found on the page. */
  found(profile: string, url: string, exit: string, outcome: ReadOutcomeKind): void;
  /** Throws SITE_PACED where the owner has visits by agents refused. */
  allow(profile: string, url: string, exit: string): void;
  /** The plan for the next page, held back as far as the limits of the site ask for it. */
  paced(profile: string, url: string, exit: string, plan: CadencePlan): CadencePlan;
}
type AuditSink = { record(event: { action: string; status: 'info' | 'warning'; detail: Record<string, unknown> }): unknown };

export interface EgressLedgerDeps {
  audit?: AuditSink;
  /** Where a probe of this egress should go, or undefined when it cannot be probed on its own. */
  probeTarget?(egress: { key: string; server: ProxyServer; profiles: string[]; sites: string[] }): Promise<ProbeTarget[] | undefined>;
  /** Move an anonymous profile to another pool node; returns whether it moved. */
  rotate?(profile: string, egress: string): Promise<boolean>;
  rotationAllowed?(profile: string): boolean;
  probe?(target: ProbeTarget): Promise<ProbeResult>;
  now?(): number;
}

interface Stored { ok: boolean; partial?: boolean; commitMs?: number; layer?: NavFailureLayer; egressFailure: boolean }
interface EgressEntry {
  key: string; server: ProxyServer; viaProxy: boolean; samples: Stored[]; breaker: boolean[]; consecutive: number;
  state: CircuitState; retryAt: number; openedAt: number; trialAt?: number; probing: boolean; trips: number;
  /** When a page last failed so that the circuit opened, or stayed open. */
  failedAt: number;
  profiles: Set<string>; lastSite?: string; lastGoodSite?: string; lastFailure?: TypedNavFailure; lastProbe?: ProbeResult & { at: string };
}
export interface Counts { total: number; byOutcome: Record<ReadOutcomeKind, number> }
interface ProfileEntry { samples: Stored[]; egress: Set<string>; reads: Counts; sites: Map<string, Counts>; slowHosts: Map<string, Record<string, number>> }

const LAYERS: readonly NavFailureLayer[] = ['proxy', 'tls', 'dns', 'connect', 'http', 'page'];
const MAX_SITES = 200;
/** For so many cooldowns after a page has failed, a probe that fails has the next page wait longer. */
const PROBES_COUNT = 3;
const emptyCounts = (): Counts => ({ total: 0, byOutcome: Object.fromEntries(READ_OUTCOMES.map(kind => [kind, 0])) as Record<ReadOutcomeKind, number> });
const round = (n: number) => Math.round(n * 1000) / 1000;

function isLoopback(address: string): boolean {
  try {
    const host = new URL(address).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
  } catch { return false; }
}

/** The egress a navigation of `profile` to `url` leaves through, or undefined when no egress is involved. The book of exits has the `seal` (ExitBook.seal). */
export function egressIdentityFor(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string, url: string, poolNode?: string, seal?: Seal): EgressIdentity | undefined {
  if (!/^https?:/i.test(url) || isLoopback(url)) return undefined;
  const { server } = routeFor(config, profile, url);
  if (server.kind === 'proxy') return { key: proxyKey(server, seal), server, viaProxy: true };
  if (server.kind === 'pool') return { key: `pool:${poolNode ?? server.selector}`, server, viaProxy: true };
  return { key: server.kind, server, viaProxy: false };
}

export type Seal = (secret: string) => string;
/**
 * A proxy by its address. A gateway that rents out exits has one address for all of them and goes by the user name, some
 * by the password, so another login there is another path. With a `seal` it is named too, without giving it away.
 */
export const proxyKey = ({ scheme, host, port, username, password }: Omit<ProxyServer & { kind: 'proxy' }, 'kind'>, seal?: Seal) =>
  `${scheme}://${host.includes(':') ? `[${host}]` : host}:${port}${seal && username !== undefined ? `#${seal(JSON.stringify([username, password])).slice(0, 8)}` : ''}`;

/** The egress key alone (`http://127.0.0.1:8888`, `pool:node-…`, `direct`, `system`, or `loopback`). */
export function egressKeyFor(config: Pick<AppConfig, 'profiles' | 'proxy'>, profile: string, url: string, poolNode?: string): string {
  return egressIdentityFor(config, profile, url, poolNode)?.key ?? 'loopback';
}

function percentile(values: number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

function windowStats(samples: Stored[]) {
  const byLayer = Object.fromEntries(LAYERS.map(layer => [layer, 0])) as Record<NavFailureLayer, number>;
  for (const sample of samples) if (sample.layer) byLayer[sample.layer]++;
  const commits = samples.flatMap(sample => sample.commitMs === undefined ? [] : [sample.commitMs]);
  const n = samples.length;
  const partials = samples.filter(sample => sample.partial).length;
  return {
    samples: n, successRate: n ? round(samples.filter(sample => sample.ok).length / n) : null,
    partialCount: partials,
    p50CommitMs: percentile(commits, 0.5) ?? null, p90CommitMs: percentile(commits, 0.9) ?? null, byLayer,
    egressFailureRate: n ? round(samples.filter(sample => sample.egressFailure).length / n) : 0
  };
}

export class EgressHealthLedger {
  private readonly egress = new Map<string, EgressEntry>();
  private readonly profiles = new Map<string, ProfileEntry>();
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  /** Set by the schedules, whose store the visits are kept in (src/schedules/ledger.ts). */
  visits?: VisitWatch;

  constructor(readonly options: EgressHealthOptions = { ...DEFAULT_EGRESS_HEALTH }, private readonly deps: EgressLedgerDeps = {}) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  forgetProfile(name: string) {
    this.profiles.delete(name);
    for (const [key, entry] of this.egress) {
      if (entry.profiles.delete(name) && !entry.profiles.size) this.egress.delete(key);
    }
  }

  private profile(name: string): ProfileEntry {
    let entry = this.profiles.get(name);
    if (!entry) this.profiles.set(name, entry = { samples: [], egress: new Set(), reads: emptyCounts(), sites: new Map(), slowHosts: new Map() });
    return entry;
  }

  /** Make an egress known (and which profile uses it) before its first navigation. */
  noteEgress(profile: string, identity: EgressIdentity): void {
    let entry = this.egress.get(identity.key);
    if (!entry) {
      entry = { key: identity.key, server: identity.server, viaProxy: identity.viaProxy, samples: [], breaker: [], consecutive: 0, state: 'closed', retryAt: 0, openedAt: 0, failedAt: 0, probing: false, trips: 0, profiles: new Set() };
      this.egress.set(identity.key, entry);
    }
    entry.profiles.add(profile);
    this.profile(profile).egress.add(identity.key);
  }

  private entry(profile: string, key: string): EgressEntry {
    if (!this.egress.has(key)) {
      const viaProxy = !['direct', 'system', 'loopback'].includes(key);
      this.noteEgress(profile, { key, viaProxy, server: viaProxy ? { kind: 'pool', selector: key } : { kind: key === 'direct' ? 'direct' : 'system' } });
    }
    const entry = this.egress.get(key)!;
    entry.profiles.add(profile);
    this.profile(profile).egress.add(key);
    return entry;
  }

  /** One real navigation through `egressKey`, made by `profile`. */
  recordNavigation(profile: string, egressKey: string, sample: NavigationSample): void {
    const entry = this.entry(profile, egressKey), owner = this.profile(profile);
    const egressFailure = !sample.ok && sample.failure?.egressSuspect === true;
    const stored: Stored = {
      ok: sample.ok,
      ...(sample.partial ? { partial: true } : {}),
      ...(sample.commitMs !== undefined ? { commitMs: Math.round(sample.commitMs) } : {}),
      ...(sample.failure ? { layer: sample.failure.layer } : {}),
      egressFailure
    };
    for (const list of [entry.samples, owner.samples]) { list.push(stored); if (list.length > this.options.windowSize) list.shift(); }
    if (sample.site && sample.slowResourceHosts?.length) {
      const table = owner.slowHosts.get(sample.site) ?? {};
      for (const h of sample.slowResourceHosts) if (h) table[h] = (table[h] ?? 0) + 1;
      owner.slowHosts.set(sample.site, table);
      while (owner.slowHosts.size > MAX_SITES) owner.slowHosts.delete(owner.slowHosts.keys().next().value!);
    }
    entry.breaker.push(egressFailure);
    if (entry.breaker.length > this.options.windowSize) entry.breaker.shift();
    if (sample.site) { entry.lastSite = sample.site; if (!egressFailure) entry.lastGoodSite = sample.site; }
    if (sample.failure) entry.lastFailure = sample.failure;
    entry.consecutive = egressFailure ? entry.consecutive + 1 : 0;
    if (!this.options.enabled || !entry.viaProxy) return;
    if (entry.state !== 'closed') {
      if (!egressFailure) this.closeCircuit(entry, entry.trialAt ? 'trial' : 'navigation');
      else if (entry.trialAt) this.openCircuit(entry, profile, 'trial');
      return;
    }
    const failures = entry.breaker.filter(Boolean).length;
    const rateTrip = entry.breaker.length >= this.options.minSamples && failures / entry.breaker.length >= this.options.failureRateThreshold;
    if (entry.consecutive >= this.options.consecutiveFailuresToTrip || rateTrip) this.openCircuit(entry, profile, rateTrip ? 'failure-rate' : 'consecutive');
  }

  /** Fail fast while the egress is degraded, instead of letting a navigation wait for its timeout. */
  assertHealthy(profile: string, egressKey: string): void {
    const entry = this.egress.get(egressKey);
    if (entry) { entry.profiles.add(profile); this.profile(profile).egress.add(egressKey); }
    if (!this.options.enabled || !entry || entry.state === 'closed') return;
    const now = this.now();
    const trialStale = entry.trialAt !== undefined && now - entry.trialAt > this.options.cooldownMs;
    if (!entry.probing && (entry.state === 'open' ? now >= entry.retryAt : trialStale)) {
      // Cooldown over without a probe verdict: this navigation is the half-open trial.
      entry.state = 'half_open';
      entry.trialAt = now;
      return;
    }
    const retryAfter = Math.max(1, entry.retryAt - now);
    const failureRate = entry.breaker.length ? round(entry.breaker.filter(Boolean).length / entry.breaker.length) : 0;
    throw new WaymarkError('EGRESS_DEGRADED', `Egress ${egressKey} for profile ${profile} is degraded (circuit open); failing fast instead of waiting for timeout. Retry after ${Math.ceil(retryAfter / 1000)} s, or use another profile or proxy.`, {
      profile, egress: egressKey, state: entry.state, retryAfter, retryAt: new Date(now + retryAfter).toISOString(),
      consecutiveFailures: entry.consecutive, failureRate,
      ...(entry.lastFailure ? { layer: entry.lastFailure.layer, netError: entry.lastFailure.netError } : {})
    });
  }

  private openCircuit(entry: EgressEntry, profile: string, reason: string): void {
    const now = this.now();
    entry.state = 'open';
    entry.openedAt = entry.trialAt && reason === 'trial' ? entry.openedAt : now;
    entry.failedAt = now;
    entry.retryAt = now + this.options.cooldownMs;
    entry.trialAt = undefined;
    entry.trips++;
    const failureRate = entry.breaker.length ? round(entry.breaker.filter(Boolean).length / entry.breaker.length) : 0;
    this.deps.audit?.record({ action: 'egress.circuit_open', status: 'warning', detail: {
      egress: entry.key, profile, reason, consecutiveFailures: entry.consecutive, failureRate, cooldownMs: this.options.cooldownMs,
      ...(entry.lastFailure ? { layer: entry.lastFailure.layer, netError: entry.lastFailure.netError } : {})
    } });
    for (const name of entry.profiles) {
      if (!this.deps.rotate || !this.deps.rotationAllowed?.(name)) continue;
      void this.deps.rotate(name, entry.key).then(moved => {
        this.deps.audit?.record({ action: 'egress.rotate', status: moved ? 'info' : 'warning', detail: { egress: entry.key, profile: name, moved } });
      }, () => undefined);
    }
    this.schedule();
  }

  private closeCircuit(entry: EgressEntry, via: string): void {
    const downMs = this.now() - entry.openedAt;
    entry.state = 'closed';
    entry.consecutive = 0;
    entry.breaker = [];
    entry.trialAt = undefined;
    entry.retryAt = 0;
    this.deps.audit?.record({ action: 'egress.circuit_closed', status: 'info', detail: { egress: entry.key, via, downMs } });
  }

  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => { void this.tick(); }, this.options.probeIntervalMs);
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    const open = [...this.egress.values()].filter(entry => entry.state !== 'closed');
    if (!open.length) { clearInterval(this.timer); this.timer = undefined; return; }
    await Promise.all(open.filter(entry => !entry.probing && !entry.trialAt).map(entry => this.probe(entry)));
  }

  private async probe(entry: EgressEntry): Promise<ProbeResult | undefined> {
    if (this.closed || entry.probing) return entry.lastProbe;
    entry.probing = true;
    const before = entry.state;
    entry.state = 'half_open';
    try {
      const sites = [...new Set([entry.lastSite, entry.lastGoodSite].filter((site): site is string => Boolean(site)))];
      const targets = await this.deps.probeTarget?.({ key: entry.key, server: entry.server, profiles: [...entry.profiles], sites }).catch(() => undefined);
      if (!targets?.length) { entry.state = before; return undefined; }
      let result: ProbeResult | undefined;
      for (const target of targets) { result = await (this.deps.probe ?? probeEgressPath)(target); if (result.ok) break; }
      entry.lastProbe = { ...result!, at: new Date(this.now()).toISOString() };
      if ((entry.state as CircuitState) === 'closed') return result;
      if (result!.ok) this.closeCircuit(entry, 'probe');
      // A probe has less time than a page and may fail where a page would not. It keeps pages away for a while, not for ever.
      else { entry.state = 'open'; entry.retryAt = Math.min(this.now(), entry.failedAt + PROBES_COUNT * this.options.cooldownMs) + this.options.cooldownMs; }
      return result;
    } finally { entry.probing = false; }
  }

  /** Probe one egress (or every egress whose circuit is not closed) right away. */
  async probeNow(egressKey?: string): Promise<Array<ReturnType<EgressHealthLedger['egressSummary']>>> {
    const entries = egressKey ? [this.egress.get(egressKey)].filter((entry): entry is EgressEntry => Boolean(entry)) : [...this.egress.values()].filter(entry => entry.state !== 'closed');
    await Promise.all(entries.map(entry => this.probe(entry)));
    return entries.map(entry => this.egressSummary(entry.key));
  }

  /** What a typed read found on a site (issue #13 shares this ledger). */
  recordReadOutcome(profile: string, site: string, outcome: ReadOutcomeKind): void {
    const entry = this.profile(profile);
    entry.reads.total++;
    entry.reads.byOutcome[outcome]++;
    let counts = entry.sites.get(site);
    if (counts) entry.sites.delete(site);
    else counts = emptyCounts();
    counts.total++;
    counts.byOutcome[outcome]++;
    entry.sites.set(site, counts);
    while (entry.sites.size > MAX_SITES) entry.sites.delete(entry.sites.keys().next().value!);
  }

  state(egressKey: string): CircuitState { return this.egress.get(egressKey)?.state ?? 'closed'; }

  egressSummary(egressKey: string) {
    const entry = this.egress.get(egressKey);
    if (!entry) return { egress: egressKey, state: 'closed' as CircuitState, ...windowStats([]), consecutiveEgressFailures: 0, trips: 0, viaProxy: false };
    const retryAfter = entry.state === 'closed' ? undefined : Math.max(0, entry.retryAt - this.now());
    return {
      egress: entry.key, state: entry.state, viaProxy: entry.viaProxy, ...windowStats(entry.samples), consecutiveEgressFailures: entry.consecutive,
      trips: entry.trips, ...(retryAfter !== undefined ? { retryAfter } : {}),
      ...(entry.lastFailure ? { lastFailure: entry.lastFailure } : {}), ...(entry.lastProbe ? { lastProbe: entry.lastProbe } : {})
    };
  }

  /** Health of one profile: its own navigation window, each egress it used, and its read outcomes per site. */
  profileHealth(profile: string) {
    const entry = this.profiles.get(profile);
    const egress = [...entry?.egress ?? []].map(key => this.egressSummary(key));
    const stats = windowStats(entry?.samples ?? []);
    return {
      profile, ...stats, consecutiveEgressFailures: Math.max(0, ...egress.map(item => item.consecutiveEgressFailures)),
      state: egress.some(item => item.state === 'open') ? 'open' : egress.some(item => item.state === 'half_open') ? 'half_open' : 'closed',
      egress, reads: entry?.reads ?? emptyCounts(),
      sites: [...entry?.sites ?? []].reverse().slice(0, 20).map(([site, counts]) => ({
        site, ...counts,
        ...(entry?.slowHosts.has(site) ? { slowResourceHosts: entry.slowHosts.get(site) } : {})
      })),
      slowResourceHostsBySite: Object.fromEntries(entry?.slowHosts ?? [])
    };
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
