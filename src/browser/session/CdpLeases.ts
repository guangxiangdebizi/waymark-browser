import { randomBytes } from 'node:crypto';
import type { Actor } from '../../audit/Actor.js';
import type { AccessContext } from '../../core/auth/access.js';
import { InputLeases, type InputLease, type LeaseEnd } from '../../core/inputLease.js';
import { WaymarkError } from '../../errors.js';
import { profileNames } from '../../profiles.js';
import { liveBrowsers, type LiveBrowser } from '../engine/attachedBrowser.js';
import { startStealthCdpProxy, type StealthProxyHandle } from '../engine/StealthCdpProxy.js';
import { assertPageScriptsAllowed } from '../pageScripts.js';
import { LeasedProfile, type LeaseCounts } from './LeasedProfile.js';
import { assertStepsUnjudged } from './leaseRules.js';
import type { RuntimeState } from './RuntimeState.js';

/** Long enough for a script's work; one that forgets its lease does not hold the profile for the day. */
export const LEASE_MS = 60 * 60_000, MAX_LEASE_MS = 8 * LEASE_MS;
/** A program that asked for a lease connects at once, and one whose connection broke comes back at once, or not at all. */
export const FIRST_CONNECT_MS = 60_000, RECONNECT_MS = 30_000;

export interface LeaseRequest {
  id: string;
  profile: string;
  actor: Actor & { taskId: string };
  access?: AccessContext;
  ttlMs?: number;
  /** Opens a tab in the profile, which starts its browser. */
  open(): Promise<unknown>;
  step(action: string, page: number | undefined, failed: boolean): void;
  /** The program connected (true) or left. */
  present(here: boolean): void;
  ended(why: LeaseEnd): void;
}

export interface GrantedLease { lease: InputLease; endpoint: string }
interface Running { proxy: StealthProxyHandle; rules: LeasedProfile; live: LiveBrowser; gone: () => void }

/** Leases of whole profiles to other programs (#106): one per profile, each behind a port of its own that closes with it. */
export class CdpLeases {
  readonly held = new InputLeases();
  private readonly running = new Map<string, Running>();
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly s: RuntimeState, private readonly waits = { first: FIRST_CONNECT_MS, again: RECONNECT_MS }) {}

  /** Throws when a lease of this profile would be refused now. Asked before anything is made for it. */
  assertFree(profile: string): void {
    this.refuseUnfit(profile);
    const other = this.held.of({ kind: 'profile', profile });
    if (other) throw this.taken(other);
  }

  async grant(request: LeaseRequest): Promise<GrantedLease> {
    const { id, profile, actor } = request, surface = { kind: 'profile', profile } as const;
    this.assertFree(profile);
    const lease = this.held.grant({ id, surface, holder: { taskId: actor.taskId, agent: actor.agent }, ttlMs: Math.min(request.ttlMs ?? LEASE_MS, MAX_LEASE_MS) }, why => {
      if (this.running.has(id)) this.finish(request, lease, why);
    })!;
    try {
      let live = this.liveOf(profile);
      if (!live) { await request.open(); live = this.liveOf(profile); }
      if (!live) throw new WaymarkError('UNSUPPORTED', `The browser of profile ${profile} takes no DevTools connection. Set the profile's engine to chrome, edge or chromium.`, { profile });
      const endpoint = await this.start(request, live);
      if (!this.held.get(id)) { this.finish(request, lease, 'task_ended'); throw new WaymarkError('TASK_STOPPED', 'The task ended while its browser started; the lease was not given.'); }
      this.s.audit.record({ actor, action: 'cdp.external.lease', status: 'success', profile, detail: { until: lease.until } });
      return { lease, endpoint };
    } catch (error) { this.held.end(id, 'surface_gone'); throw error; }
  }

  end(id: string, why: LeaseEnd): boolean { return this.held.end(id, why); }

  /** Every lease ends and its port is closed. */
  async endAll(why: LeaseEnd): Promise<void> {
    for (const { id } of this.held.list()) this.end(id, why);
    await this.closed();
  }

  /** Until the ports of the leases that ended are closed. */
  async closed(): Promise<void> { await Promise.all(this.closing); }

  private liveOf(profile: string): LiveBrowser | undefined { return liveBrowsers().find(live => live.config === this.s.config && live.profile === profile); }

  private refuseUnfit(profile: string): void {
    if (!profileNames(this.s.config).includes(profile)) throw new WaymarkError('USAGE', `There is no profile ${profile}.`, { profile, profiles: profileNames(this.s.config) });
    this.s.assertNotPaused();
    // Whoever has DevTools runs scripts, whatever else it does.
    assertPageScriptsAllowed(this.s.config);
    assertStepsUnjudged(this.s.config);
    if (this.s.shards?.isEnabled()) throw new WaymarkError('UNSUPPORTED', 'Profiles that run in engine shards cannot be leased. Turn shards off for this instance.', { profile });
    if (this.liveOf(profile)) return;
    const engine = this.s.externalEngines.chooseExternal(profile, undefined, Boolean(this.s.driver)) ?? (this.s.driver ? 'electron' : 'chromium');
    if (!['chrome', 'edge', 'chromium'].includes(engine)) {
      throw new WaymarkError('UNSUPPORTED', `Profile ${profile} runs on ${engine === 'electron' ? "the Waymark window's own engine, where DevTools would reach the window itself" : `${engine}, which speaks no DevTools protocol`}. Set the profile's engine to chrome, edge or chromium.`, { profile, engine });
    }
  }

  private taken({ surface, holder, until }: InputLease): WaymarkError {
    return new WaymarkError('ACTION_DENIED', `Another program holds this profile until ${until} (task ${holder.taskId}). Nothing was changed. Wait for it, or end that task.`, { taskId: holder.taskId, until, ...(surface.kind === 'profile' ? { profile: surface.profile } : {}) });
  }

  private async start(request: LeaseRequest, live: LiveBrowser): Promise<string> {
    const { id, actor, access } = request;
    let timer: NodeJS.Timeout | undefined, here = false;
    const wait = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => this.end(id, 'holder_gone'), ms); timer.unref(); };
    const rules = new LeasedProfile(this.s, {
      live, actor, access, step: request.step,
      connected: () => { clearTimeout(timer); here = true; request.present(true); },
      disconnected: () => { if (!here) return; here = false; rules.letGo(); void live.present().catch(() => undefined); request.present(false); if (this.held.get(id)) wait(this.waits.again); }
    });
    await rules.watch();
    const secret = randomBytes(24).toString('base64url');
    const proxy = await startStealthCdpProxy(`http://127.0.0.1:${live.port}`, { door: { secret, governance: rules }, capture: (target, params) => this.picture(live, target, params) });
    const gone = () => this.end(id, 'surface_gone');
    live.browser.once('disconnected', gone);
    this.running.set(id, { proxy, rules, live, gone });
    wait(this.waits.first);
    return `${proxy.endpoint}/${secret}`;
  }

  /** The session that holds the tab's identity takes the picture (#178); a second one asking for an area would drop the screen. */
  private async picture(live: LiveBrowser, target: string, params: Record<string, unknown>): Promise<string | undefined> {
    for (const page of live.context.pages()) {
      if (await this.s.targetIdOf(page).catch(() => undefined) !== target) continue;
      const session = await live.context.newCDPSession(page);
      try { return (await session.send('Page.captureScreenshot', params)).data; }
      finally { await session.detach().catch(() => undefined); }
    }
    return undefined;
  }

  private finish(request: LeaseRequest, lease: InputLease, why: LeaseEnd): void {
    const running = this.running.get(lease.id)!;
    this.running.delete(lease.id);
    running.rules.end();
    running.live.browser.off('disconnected', running.gone);
    const closing = running.proxy.close().then(() => running.live.present()).catch(() => undefined).finally(() => this.closing.delete(closing));
    this.closing.add(closing);
    this.s.audit.record({ actor: request.actor, action: 'cdp.external.end', status: 'info', profile: request.profile, detail: { why, ...running.rules.counts satisfies LeaseCounts } });
    request.ended(why);
  }
}

const services = new WeakMap<RuntimeState, CdpLeases>();
/** The leases of a runtime; made with the first one. */
export function leasesOf(s: RuntimeState): CdpLeases {
  return services.get(s) ?? services.set(s, new CdpLeases(s)).get(s)!;
}
export const endLeases = async (s: RuntimeState, why: LeaseEnd): Promise<void> => { await services.get(s)?.endAll(why); };
