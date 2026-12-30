import { app, screen, session, type Debugger, type Session, type WebContents } from 'electron';
import { systemVersion } from '../core/systemVersion.js';
import type { AppConfig } from '../types.js';
import { echoReader, hostGeo } from '../browser/network/egressGeo.js';
import { hostUserAgentOverride, type UserAgentOverride } from '../browser/persona/engineUa.js';
import { appliedDevice } from '../browser/persona/deviceRotation.js';
import { identityLedger } from '../browser/persona/identityLedger.js';
import { launchIdentity, type LaunchIdentity } from '../browser/persona/identityLaunch.js';
import { hostGpuOf } from '../browser/engine/cdpEcho.js';
import type { WorkerIdentity } from '../browser/engine/targetOwners.js';
import { applyPersonaCdpOverrides, buildEngineInitScript, ownsGeo, personaCdpOverrides, placeOverrides, type PersonaCdpOverrides } from '../browser/persona/PersonaInjector.js';
import { keepWhileLeaving, leavingPageScript } from '../browser/persona/leavingPage.js';
import { LOCALE_METHOD, LocaleHolder, localeOf } from '../browser/persona/localeHolder.js';
import type { DevicePersona } from '../browser/persona/PersonaCatalog.js';
import { sessionFetch } from './netFetch.js';
import { shouldAdoptElectronPersona } from './profileRouter.js';
import { sendAsChrome } from './requestHeaders.js';

/**
 * Issue #15: the Electron applier of a profile's identity (src/browser/persona/IdentityResolver.ts decides it).
 *
 * Session level (prepareSession, before the profile's first tab loads): the User-Agent and Accept-Language of requests
 * that belong to no tab (service workers, prefetch), and the client hints and the order of the headers (requestHeaders.ts).
 * Tab level: every WebContents of a profile's session (tabs, their popups, tabs moved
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
  audit(event: { action: string; status: 'info' | 'warning' | 'failure'; detail: Record<string, unknown> }): void;
}

interface ProfileIdentity {
  launched: LaunchIdentity;
  override: UserAgentOverride;
  /** Persona mode only: the Emulation overrides and the init script. */
  persona?: { device: DevicePersona; cdp: PersonaCdpOverrides };
}

const WORKERS = new Set(['worker', 'shared_worker', 'service_worker']);
/** What a press begins with. It may send the page to another site. */
const PRESS: ReadonlySet<string> = new Set(['mouseDown', 'rawKeyDown', 'keyDown', 'touchStart', 'gestureTap']);

export class PersonaApplier {
  /** Per profile: its identity, settled by prepareSession (a tab created while the proxy is still being set waits for it). */
  private readonly profiles = new Map<string, { promise: Promise<ProfileIdentity | undefined>; settle(value: Promise<ProfileIdentity | undefined>): void }>();
  private readonly pending = new WeakMap<WebContents, Promise<void>>();
  private readonly applied = new WeakMap<WebContents, ProfileIdentity>();
  /** Tabs that a page opened. */
  private readonly opened = new WeakSet<WebContents>();
  /** The DevTools sessions of the cross-site frames in a tab. */
  private readonly frames = new WeakMap<WebContents, Set<string>>();

  /** The tabs with an identity, and which of them holds the locale of its process. */
  private readonly shown = new Set<WebContents>();
  private readonly locale = new LocaleHolder<WebContents>((contents, locale) => contents.debugger.sendCommand(LOCALE_METHOD, locale ? { locale } : {}));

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

  /**
   * A tab that a page opened (desktopMain.ts) has that page's identity, and begins to load as soon as the window has taken
   * it. While a tab navigates, DevTools keeps back what it is told until the document is there, so all of it goes out in
   * this very turn, and the first request waits for the answers (accessHooks.ts).
   */
  follow(contents: WebContents, opener: WebContents): void {
    this.opened.add(contents);
    const identity = this.applied.get(opener), profile = this.ports.profileOfSession(contents.session);
    if (!identity || !profile) return;
    // Without an opener there is no renderer yet, and nobody who could answer. A script address brings one up at once; that
    // it is there, DevTools learns from a navigation that ends, and this one ends before anything is loaded.
    if (!contents.mainFrame.osProcessId) {
      for (const address of ['javascript:void 0', 'data:,']) contents.loadURL(address).catch(() => undefined);
      contents.stop();
      // No request that could wait. The address is the page's own, so it does not matter who asks for it.
      contents.once('did-start-navigation', ({ url }) => {
        // Chrome does not survive a stop within this event.
        if (url.startsWith('blob:')) setImmediate(() => { if (!contents.isDestroyed()) contents.stop(); void this.ready(contents).then(() => contents.loadURL(url)).catch(() => undefined); });
      });
    }
    // The new page is to hold the locale, wherever it goes: what `apply` sends finds the place free.
    else if (identity.persona) this.locale.freeFor(contents, this.beside(contents));
    this.settle(contents, profile, this.apply(contents, profile, identity));
  }

  /** The tab is used by somebody or sent to an address: it holds the locale of its process now. */
  inUse(contents: WebContents): void {
    const persona = this.applied.get(contents)?.persona;
    if (persona && !contents.isDestroyed()) this.locale.give(contents, localeOf(persona.device), this.beside(contents));
  }

  private beside(contents: WebContents): WebContents[] {
    const { osProcessId } = contents.mainFrame;
    return [...this.shown].filter(other => other !== contents && !other.isDestroyed() && other.mainFrame.osProcessId === osProcessId);
  }

  /** The tab stays, shows its pages in one process after another, and leaves the one before without a locale each time. */
  private holdLocale(contents: WebContents): void {
    const { session: store } = contents, again = () => { for (const other of this.shown) if (other !== contents && !other.isDestroyed() && other.session === store) this.restorePlace(other); };
    let home = contents.mainFrame.osProcessId;
    this.shown.add(contents);
    contents.on('input-event', (_event, { type }) => { if (PRESS.has(type)) this.inUse(contents); });
    contents.on('did-navigate', () => { const now = contents.mainFrame.osProcessId; if (now !== home) again(); home = now; });
    contents.once('destroyed', () => { this.shown.delete(contents); this.locale.gone(contents); again(); });
  }

  /** DPR and screen of a tab's persona (the runtime keeps them when it sizes a hidden page). */
  deviceMetrics(contents: WebContents): { deviceScaleFactor: number; screenWidth: number; screenHeight: number } | undefined {
    const metrics = this.applied.get(contents)?.persona?.cdp.deviceMetrics;
    return metrics ? { deviceScaleFactor: metrics.deviceScaleFactor, screenWidth: metrics.screenWidth, screenHeight: metrics.screenHeight } : undefined;
  }

  /** What the workers of the tab's profile show that belong to no tab (engine/targetOwners.ts). */
  workerIdentity(contents: WebContents): WorkerIdentity | undefined {
    const identity = this.applied.get(contents);
    return identity && { userAgent: identity.override, ...(identity.persona ? { persona: identity.persona.device } : {}) };
  }

  /** A document took the time zone and locale of its process along when it left. */
  restorePlace(contents: WebContents): void {
    const persona = this.applied.get(contents)?.persona;
    if (!persona || contents.isDestroyed() || !contents.debugger.isAttached()) return;
    for (const session of [undefined, ...this.frames.get(contents) ?? []]) for (const [method, params] of placeOverrides(persona.device)) contents.debugger.sendCommand(method, params, session).then(() => { if (!session && method === LOCALE_METHOD) this.locale.took(contents, params.locale); }, () => undefined);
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
        read: echoReader(sessionFetch(store)), poolRegion: () => this.ports.poolRegion(profile), poolNode: () => this.ports.poolNode?.(profile),
        readGpu: async () => hostGpuOf((await app.getGPUInfo('complete').catch(() => undefined) as { auxAttributes?: Record<string, unknown> } | undefined)?.auxAttributes),
        host: hostGeo(app.getLocale(), Intl.DateTimeFormat().resolvedOptions().timeZone)
      });
      if (launched.identity.mode === 'host') {
        const { ownSystem } = launched.identity, override = hostUserAgentOverride(app.userAgentFallback, process.versions.chrome, process.platform, process.arch, ownSystem && await systemVersion());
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
    sendAsChrome(store, identity.override.userAgentMetadata);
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
    const turn = new Promise<void>(done => { setImmediate(done); });
    // One that a page opened is taken over in this same turn (follow).
    this.settle(contents, profile!, turn.then(() => this.opened.has(contents) ? undefined : this.attach(contents, profile!)));
  }

  private settle(contents: WebContents, profile: string, done: Promise<void>): void {
    this.pending.set(contents, done.catch(error => {
      // A tab opened for a file is closed again before a document is there.
      if (contents.isDestroyed()) return;
      this.ports.audit({ action: 'persona.apply_failed', status: 'failure', detail: { profile, engine: 'electron', stage: 'attach', error: (error as Error).message } });
    }));
  }

  private async attach(contents: WebContents, profile: string): Promise<void> {
    if (this.ports.usesElectron && !this.ports.usesElectron(profile)) return;
    const identity = await this.entry(profile).promise;
    if (!identity || contents.isDestroyed()) return;
    // DevTools commands reach a renderer only once it exists: a tab that has not loaded anything gets about:blank first.
    if (!contents.getURL()) await contents.loadURL('about:blank').catch(() => undefined);
    if (!contents.isDestroyed()) await this.apply(contents, profile, identity);
  }

  private async apply(contents: WebContents, profile: string, identity: ProfileIdentity): Promise<void> {
    const debug = contents.debugger;
    debug.attach('1.3');
    debug.on('detach', (_event, reason) => {
      if (reason !== 'target closed') this.ports.audit({ action: 'persona.detached', status: 'warning', detail: { profile, engine: 'electron', reason } });
    });
    const frames = new Set<string>();
    this.frames.set(contents, frames);
    debug.on('message', (_event, method, params: { sessionId?: string; targetInfo?: { type?: string } }) => {
      if (method === 'Target.detachedFromTarget' && params.sessionId) frames.delete(params.sessionId);
      if (method !== 'Target.attachedToTarget' || !params.sessionId) return;
      const type = params.targetInfo?.type ?? 'iframe';
      if (type === 'iframe') frames.add(params.sessionId);
      void this.applyTarget(debug, identity, type, params.sessionId);
    });
    this.applied.set(contents, identity);
    if (identity.persona) this.holdLocale(contents);
    await this.applyTarget(debug, identity, 'page', undefined, this.opened.has(contents), locale => this.locale.took(contents, locale));
    const { identity: effective, alignment, countries } = identity.launched;
    identityLedger.record({
      profile, engine: 'electron', mode: effective.mode, reason: effective.reason, engineChrome: process.versions.chrome, geoAlignment: alignment,
      ...(countries ? { countries } : {}), ...(effective.mode === 'persona' ? { visitorId: effective.persona.visitorId, timezone: effective.persona.geo.timezone, device: appliedDevice(effective.persona) } : {})
    });
  }

  /**
   * One target: the tab itself (no session id), or a cross-site iframe or worker that waits to be let go. Every command is
   * sent before the first answer is waited for. `opened`: the page that opened this tab can already reach into it.
   */
  private async applyTarget(debug: Debugger, identity: ProfileIdentity, type: string, sessionId?: string, opened = false, took?: (locale: unknown) => void): Promise<void> {
    // The tab's own UA and init script must land (the ledger says "applied" only then); the rest is best effort.
    const must = async (method: string, params: Record<string, unknown> = {}) => { const answer = await debug.sendCommand(method, params, sessionId); if (method === LOCALE_METHOD) took?.(params.locale); return answer; };
    const send = (method: string, params: Record<string, unknown> = {}) => must(method, params).catch(() => undefined);
    const required = type === 'page' ? must : send;
    const around = () => send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const go = () => send('Runtime.runIfWaitingForDebugger');
    const persona = identity.persona, worker = WORKERS.has(type);
    try {
      // A worker is let go with the last command and not after the answers: a new service worker gives none before its script
      // is there, which Chrome asks for only then. No site could register one from the first page of it (#416).
      if (persona) {
        const target = worker ? 'worker' : type === 'page' ? 'page' : 'iframe', source = buildEngineInitScript(persona.device, target, screen.getPrimaryDisplay().scaleFactor) + (worker ? '' : leavingPageScript(persona.device, { identity: true }));
        const [taken] = await Promise.all([
          applyPersonaCdpOverrides(must, persona.device, target),
          worker ? source && send('Runtime.evaluate', { expression: source, silent: true }) : send('Page.enable'),
          !worker && source && required('Page.addScriptToEvaluateOnNewDocument', { source, ...(opened ? { runImmediately: true } : {}) }),
          around(), worker && go()
        ]);
        if (!taken && type === 'page') throw new Error('Emulation.setUserAgentOverride was refused');
      } else await Promise.all([required(worker ? 'Network.setUserAgentOverride' : 'Emulation.setUserAgentOverride', { ...identity.override }),
        !worker && send('Page.enable'), !worker && send('Page.addScriptToEvaluateOnNewDocument', { source: keepWhileLeaving({ brands: identity.override.userAgentMetadata.brands }) }), around(), worker && go()]);
    } finally {
      if (sessionId && !worker) await go();
    }
  }
}
