import { app, screen, session, type Debugger, type Session, type WebContents } from 'electron';
import type { AppConfig } from '../types.js';
import { echoReader, hostGeo } from '../browser/network/egressGeo.js';
import { hostUserAgentOverride, lowEntropyClientHints, sendsClientHints, type UserAgentOverride } from '../browser/persona/engineUa.js';
import { appliedDevice } from '../browser/persona/deviceRotation.js';
import { identityLedger } from '../browser/persona/identityLedger.js';
import { launchIdentity, type LaunchIdentity } from '../browser/persona/identityLaunch.js';
import { hostGpuOf } from '../browser/engine/cdpEcho.js';
import { applyPersonaCdpOverrides, buildEngineInitScript, ownsGeo, personaCdpOverrides, type PersonaCdpOverrides } from '../browser/persona/PersonaInjector.js';
import type { DevicePersona } from '../browser/persona/PersonaCatalog.js';
import { sessionFetch, type SessionFetchOptions } from './netFetch.js';
import { shouldAdoptElectronPersona } from './profileRouter.js';

/**
 * Issue #15: the Electron applier of a profile's identity (src/browser/persona/IdentityResolver.ts decides it).
 *
 * Session level (prepareSession, before the profile's first tab loads): the User-Agent and Accept-Language of requests
 * that belong to no tab (service workers, prefetch), and the low-entropy client hints Chrome sends on secure requests
 * (Electron sends none of its own). Tab level: every WebContents of a profile's session (tabs, their popups, tabs moved
 * to their own window) gets its overrides through its own DevTools client before its first document, and so do its
 * cross-site iframes and workers (auto-attach, paused until done). Waymark's own windows use uiSession(), which no
 * profile owns, so they are left alone. This is the only place that sets a shell tab's identity.
 */

/** The browser session of Waymark's own UI (the window, its input shield, the console windows, toasts): no profile's. */
export function uiSession(): Session { return session.fromPartition('persist:waymark-ui'); }

export interface PersonaApplierPorts {
  config: AppConfig;
  /** The profile whose browser session this is; undefined for Waymark's own UI and any other session. */
  profileOfSession(store: Session): string | undefined;
  /** Whether a profile actually renders business pages in Electron (false when routed to external Chrome/Edge). */
  usesElectron?(profile: string): boolean;
  /** Override for uiSession() detection (used by unit tests outside Electron). */
  isUiSession?(store: Session): boolean;
  poolRegion(profile: string): string | undefined;
  poolNode?(profile: string): string | undefined;
  proxyLogin?: SessionFetchOptions['proxyLogin'];
  audit(event: { action: string; status: 'info' | 'warning' | 'failure'; detail: Record<string, unknown> }): void;
}

interface ProfileIdentity {
  launched: LaunchIdentity;
  override: UserAgentOverride;
  /** Persona mode only: the Emulation overrides and the init script. */
  persona?: { device: DevicePersona; cdp: PersonaCdpOverrides };
}

const WORKERS = new Set(['worker', 'shared_worker', 'service_worker']);

export class PersonaApplier {
  /** Per profile: its identity, settled by prepareSession (a tab created while the proxy is still being set waits for it). */
  private readonly profiles = new Map<string, { promise: Promise<ProfileIdentity | undefined>; settle(value: Promise<ProfileIdentity | undefined>): void }>();
  private readonly pending = new WeakMap<WebContents, Promise<void>>();
  private readonly applied = new WeakMap<WebContents, ProfileIdentity>();

  constructor(private readonly ports: PersonaApplierPorts) {}

  install(): void { app.on('web-contents-created', (_event, contents) => this.adopt(contents)); }

  /** The profile's identity on its session: decided (geo probe over this session, at most 4 s) before any tab loads. */
  prepareSession(store: Session, profile: string): Promise<void> {
    const prepared = this.decide(store, profile).then(identity => { if (identity) this.applySession(store, identity); return identity; });
    this.entry(profile).settle(prepared);
    return prepared.then(() => undefined);
  }

  reset(profile: string) { this.profiles.delete(profile); }

  private entry(profile: string) {
    let entry = this.profiles.get(profile);
    if (!entry) {
      let settle!: (value: Promise<ProfileIdentity | undefined>) => void;
      const promise = new Promise<ProfileIdentity | undefined>(resolve => { settle = resolve; });
      entry = { promise, settle };
      this.profiles.set(profile, entry);
    }
    return entry;
  }

  /** Resolves when a WebContents' identity is in place (or it belongs to no profile): its first load waits for this. */
  ready(contents: WebContents): Promise<void> { return this.pending.get(contents) ?? Promise.resolve(); }

  /** DPR and screen of a tab's persona (the runtime keeps them when it sizes a hidden page). */
  deviceMetrics(contents: WebContents): { deviceScaleFactor: number; screenWidth: number; screenHeight: number } | undefined {
    const metrics = this.applied.get(contents)?.persona?.cdp.deviceMetrics;
    return metrics ? { deviceScaleFactor: metrics.deviceScaleFactor, screenWidth: metrics.screenWidth, screenHeight: metrics.screenHeight } : undefined;
  }

  /** Put the persona's device metrics back after another DevTools client cleared the emulation (the runtime's viewport fit). */
  async reapplyMetrics(contents: WebContents): Promise<void> {
    const persona = this.applied.get(contents)?.persona;
    if (!persona || contents.isDestroyed() || !contents.debugger.isAttached()) return;
    // Chrome ignores values a session has already set, also when another one cleared them since (#178).
    await contents.debugger.sendCommand('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', persona.cdp.deviceMetrics).catch(() => undefined);
  }

  private async decide(store: Session, profile: string): Promise<ProfileIdentity | undefined> {
    try {
      const launched = await launchIdentity({
        config: this.ports.config, profile, engine: 'electron', engineChrome: process.versions.chrome,
        read: echoReader(sessionFetch(store, { proxyLogin: this.ports.proxyLogin })), poolRegion: () => this.ports.poolRegion(profile), poolNode: () => this.ports.poolNode?.(profile),
        readGpu: async () => hostGpuOf((await app.getGPUInfo('complete').catch(() => undefined) as { auxAttributes?: Record<string, unknown> } | undefined)?.auxAttributes),
        host: hostGeo(app.getLocale(), Intl.DateTimeFormat().resolvedOptions().timeZone)
      });
      if (launched.identity.mode === 'host') {
        const override = hostUserAgentOverride(app.userAgentFallback, process.versions.chrome);
        return override ? { launched, override } : undefined;
      }
      const device = launched.identity.persona, cdp = personaCdpOverrides(device);
      return { launched, override: cdp.userAgentOverride as UserAgentOverride, persona: { device, cdp } };
    } catch (error) {
      this.ports.audit({ action: 'persona.apply_failed', status: 'failure', detail: { profile, engine: 'electron', stage: 'resolve', error: (error as Error).message } });
      return undefined;
    }
  }

  private applySession(store: Session, identity: ProfileIdentity): void {
    const persona = identity.launched.identity.mode === 'persona' ? identity.launched.identity.persona : undefined;
    if (persona) {
      if (ownsGeo(persona)) store.setUserAgent(identity.override.userAgent, persona.geo.languages.join(','));
      else store.setUserAgent(identity.override.userAgent);
    }
    const hints = lowEntropyClientHints(identity.override.userAgentMetadata);
    store.webRequest.onBeforeSendHeaders((details, callback) => {
      if (!sendsClientHints(details.url)) { callback({ requestHeaders: details.requestHeaders }); return; }
      const present = new Set(Object.keys(details.requestHeaders).map(name => name.toLowerCase()));
      const added = Object.fromEntries(Object.entries(hints).filter(([name]) => !present.has(name)));
      callback({ requestHeaders: { ...details.requestHeaders, ...added } });
    });
  }

  adopt(contents: WebContents): void {
    const isUi = this.ports.isUiSession
      ? this.ports.isUiSession(contents.session)
      : typeof session?.fromPartition === 'function' && contents.session === uiSession();
    const profile = isUi ? undefined : this.ports.profileOfSession(contents.session);
    if (!shouldAdoptElectronPersona({
      contentsType: contents.getType(),
      isUiSession: isUi,
      profile,
      usesElectron: this.ports.usesElectron,
    })) return;
    this.pending.set(contents, this.attach(contents, profile!).catch(error => {
      this.ports.audit({ action: 'persona.apply_failed', status: 'failure', detail: { profile, engine: 'electron', stage: 'attach', error: (error as Error).message } });
    }));
  }

  private async attach(contents: WebContents, profile: string): Promise<void> {
    if (this.ports.usesElectron && !this.ports.usesElectron(profile)) return;
    const identity = await this.entry(profile).promise;
    if (!identity || contents.isDestroyed()) return;
    // DevTools commands reach a renderer only once it exists: a tab that has not loaded anything gets about:blank first.
    if (!contents.getURL()) await contents.loadURL('about:blank').catch(() => undefined);
    if (contents.isDestroyed()) return;
    const debug = contents.debugger;
    debug.attach('1.3');
    debug.on('detach', (_event, reason) => {
      if (reason !== 'target closed') this.ports.audit({ action: 'persona.detached', status: 'warning', detail: { profile, engine: 'electron', reason } });
    });
    debug.on('message', (_event, method, params: { sessionId?: string; targetInfo?: { type?: string } }) => {
      if (method === 'Target.attachedToTarget' && params.sessionId) void this.applyTarget(debug, identity, params.targetInfo?.type ?? 'iframe', params.sessionId);
    });
    await this.applyTarget(debug, identity, 'page');
    this.applied.set(contents, identity);
    const { identity: effective, alignment, countries } = identity.launched;
    identityLedger.record({
      profile, engine: 'electron', mode: effective.mode, reason: effective.reason, engineChrome: process.versions.chrome, geoAlignment: alignment,
      ...(countries ? { countries } : {}), ...(effective.mode === 'persona' ? { visitorId: effective.persona.visitorId, timezone: effective.persona.geo.timezone, device: appliedDevice(effective.persona) } : {})
    });
  }

  /** One target: the tab itself (no session id), a cross-site iframe, or a worker that waits until this is done. */
  private async applyTarget(debug: Debugger, identity: ProfileIdentity, type: string, sessionId?: string): Promise<void> {
    // The tab's own UA and init script must land (the ledger says "applied" only then); the rest is best effort.
    const must = (method: string, params: Record<string, unknown> = {}) => debug.sendCommand(method, params, sessionId);
    const send = (method: string, params: Record<string, unknown> = {}) => must(method, params).catch(() => undefined);
    const required = type === 'page' ? must : send;
    const persona = identity.persona;
    try {
      const worker = WORKERS.has(type);
      if (persona) {
        const target = worker ? 'worker' : type === 'page' ? 'page' : 'iframe', source = buildEngineInitScript(persona.device, target, screen.getPrimaryDisplay().scaleFactor);
        if (!await applyPersonaCdpOverrides(must, persona.device, target) && type === 'page') throw new Error('Emulation.setUserAgentOverride was refused');
        if (worker && source) await send('Runtime.evaluate', { expression: source, silent: true });
        if (!worker) await send('Page.enable');
        if (!worker && source) await required('Page.addScriptToEvaluateOnNewDocument', { source });
      } else await required(worker ? 'Network.setUserAgentOverride' : 'Emulation.setUserAgentOverride', { ...identity.override });
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    } finally {
      if (sessionId) await send('Runtime.runIfWaitingForDebugger');
    }
  }
}
