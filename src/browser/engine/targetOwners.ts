import { siteOfUrl } from '../network/place.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import { placeOverrides, sharedOverrides } from '../persona/PersonaInjector.js';
import type { UserAgentOverride } from '../persona/engineUa.js';
import { phoneMetrics } from '../persona/phonePersona.js';
import type { SendClient, SessionState, UpCall } from './stealthWorlds.js';

/** A picture that is still coming when its page goes comes within this time. One takes 30 to 120 ms. */
const LAST_FRAME_MS = 500;
/** A full-page picture of a long page takes seconds; the caller's own limit is shorter. */
const CAPTURE_TIMEOUT_MS = 30_000;

/**
 * Takes the picture in the app that owns the tab's identity (the desktop app's own tabs). Undefined: not such a tab, the
 * command goes on as it came.
 */
export type AppCapture = (targetId: string, params: Record<string, unknown>) => Promise<string | undefined>;

/**
 * One DevTools session per target holds the persona: the first one, which stays as long as the tab (#178). Chrome keeps
 * a target's screen and DPR for the session that set them and drops them for the page when another session that set
 * them too detaches, or takes a picture of an area. Setting the same values again then does nothing, so a lost
 * persona does not come back by itself. Later sessions are guests: they get no overrides of their own.
 */
export class TargetOwners {
  private readonly owners = new Map<string, string>();
  private readonly pictures = new Map<string, Promise<unknown>>();
  /** Ends the picture a target is being taken now. */
  private readonly underWay = new Map<string, (error: Error) => void>();

  /**
   * One picture of a target after the other (#273). For a picture Chrome gives a tab with a screen of its own another view
   * size and puts the old one back when it is done. Where a second picture waits for its frame at that moment, it gets
   * a surface of scale 1 and fills up its size with repetitions of it.
   */
  async picture<T>(targetId: string, take: () => Promise<T>): Promise<T> {
    const next = async () => {
      let end!: (error: Error) => void;
      const ended = new Promise<never>((_resolve, reject) => { end = reject; });
      this.underWay.set(targetId, end);
      try { return await Promise.race([take(), ended]); } finally { if (this.underWay.get(targetId) === end) this.underWay.delete(targetId); }
    };
    const before = this.pictures.get(targetId), mine = (before ?? Promise.resolve()).then(next, next);
    this.pictures.set(targetId, mine);
    try { return await mine; } finally { if (this.pictures.get(targetId) === mine) this.pictures.delete(targetId); }
  }

  /** The tab shows another document. Chrome often never answers for a picture of the one before; it must not hold up the next. */
  navigated(targetId: string): void {
    const end = this.underWay.get(targetId);
    if (end) setTimeout(() => end(new Error('The page went on to another document before its picture was taken.')), LAST_FRAME_MS).unref();
  }

  /** A session was attached to this target. */
  attached(targetId: string, sid: string, sess: SessionState): void {
    if (!targetId) return;
    sess.targetId = targetId;
    const owner = this.owners.get(targetId);
    if (owner === undefined) this.owners.set(targetId, sid);
    else if (owner !== sid) sess.guestOf = owner;
  }

  detached(sid: string, sess: SessionState | undefined): void {
    if (sess?.targetId && this.owners.get(sess.targetId) === sid) this.owners.delete(sess.targetId);
  }

  /** The sessions that hold an identity now. */
  sessions(): string[] { return [...this.owners.values()]; }
}

/** What the browser itself must be started with, because no DevTools session owns it. */
export interface BrowserOwned { userAgent?: string; languages?: string }

/**
 * The part of a persona no target owns (#144). The script of a service worker is fetched by the browser before the
 * worker is a target: the request that registers it, and every later look for a new version. DevTools overrides of the
 * page or the worker never reach it, so it carried the machine's own languages. Shared and service workers read
 * `navigator.userAgent` from the browser as well. Only start options set these.
 */
export function browserOwnedSwitches({ userAgent, languages }: BrowserOwned): string[] {
  return [...(userAgent ? [`--user-agent=${userAgent}`] : []), ...(languages ? [`--accept-lang=${languages}`] : [])];
}

export interface WorkerIdentity { persona?: DevicePersona; userAgent: UserAgentOverride }

/**
 * The tabs of the desktop app have their identity from a DevTools client of the app (app/personaApplier.ts), one for each
 * tab. Shared and service workers belong to no tab, and Chrome does not show them to such a client: only this proxy meets
 * them (#416). They get what the tabs of their profile have, asked for by one of these.
 */
export interface WorkerPorts {
  identity(tab: string): WorkerIdentity | undefined;
  /** The tab says again where it is: another document took that along when it left their process. */
  placeAgain(tab: string): void;
  /** The tab is about to be sent to an address. */
  inUse(tab: string): void;
}

/** The pages in the renderer process of this one, as far as DevTools tells: those of its site among the ones that opened each other. */
export function pagesBeside(sid: string, sess: SessionState, owners: TargetOwners, sessions: ReadonlyMap<string, SessionState>): string[] {
  const groupOf = ({ group, targetId }: SessionState) => group ?? targetId, siteOfHost = (host: string | undefined) => host && siteOfUrl(`http://${host}`), site = siteOfHost(sess.host);
  return owners.sessions().filter(other => { const page = other !== sid && sessions.get(other); return page && page.type === 'page' && groupOf(page) === groupOf(sess) && siteOfHost(page.host) === site; });
}
/** A tab that a page opened and can reach begins in that page's process, whatever address it goes to. */
export function openedBy(opener: unknown, child: SessionState, sessions: ReadonlyMap<string, SessionState>): void {
  const by = opener ? [...sessions.values()].find(({ type, targetId, guestOf }) => type === 'page' && targetId === opener && !guestOf) : undefined;
  if (by) { child.group = by.group ?? by.targetId; child.host ??= by.host; }
}

/** The tabs of the profile a session belongs to, by target. */
export function tabsBeside({ context }: Pick<SessionState, 'context'>, sessions: ReadonlyMap<string, SessionState>): string[] {
  return context === undefined ? [] : [...new Set([...sessions.values()].flatMap(other => other.type === 'page' && other.context === context && other.targetId ? [other.targetId] : []))];
}

/** What can hold the time zone and locale of a renderer process for the others in it. */
export const PLACE_HOLDERS: ReadonlySet<string> = new Set(['page', 'iframe', 'service_worker']);

const otherPlatform = (persona: DevicePersona): boolean => Boolean(persona.phone || persona.allowCrossOs);

type Send = (method: string, params: Record<string, unknown>, sid: string) => void;

/**
 * Chrome keeps some overrides for a whole page or a whole renderer process, and drops them when any session leaves, not
 * only the one that set them (measured on 159): the platform of a page when a guest detaches, the time zone and locale
 * of a process when the tab that held them closes or goes to another site, or the service worker that held them ends. The
 * owners that stay set theirs again.
 */
export function restoreIdentity(owners: TargetOwners, persona: DevicePersona | undefined, left: Pick<SessionState, 'guestOf' | 'type'>, typeOf: (sid: string) => string, send: Send, moved = false): void {
  if (!persona || !PLACE_HOLDERS.has(left.type)) return;
  if (left.guestOf && !otherPlatform(persona)) return;
  for (const sid of left.guestOf ? [left.guestOf] : owners.sessions()) {
    const type = typeOf(sid);
    if (type === 'page' || type === 'iframe') for (const [method, params] of moved ? placeOverrides(persona) : sharedOverrides(persona, !left.guestOf)) send(method, params, sid);
  }
}

/** A service worker lives on without the page that held the place of their process (#416). */
export function workersStay(left: Pick<SessionState, 'context'>, sessions: ReadonlyMap<string, SessionState>, send: Send): void {
  for (const [sid, { type, context, persona }] of sessions) if (type === 'service_worker' && persona && context === left.context) for (const [method, params] of placeOverrides(persona)) send(method, params, sid);
}

interface OwnerPorts { upCall: UpCall; sendClient: SendClient }
export interface CapturePorts extends OwnerPorts { owners: TargetOwners; isSessionAlive: (sid: string | undefined, sess: SessionState) => boolean; app?: AppCapture }

/** A phone's page gets another height while its keyboard is open (#249): from the owner of its screen, whoever asks. */
export function phoneHeight(msg: { id: number; params?: Record<string, unknown> }, sid: string | undefined, sess: SessionState, persona: DevicePersona | undefined, ports: OwnerPorts): void {
  const via = sid ? { sessionId: sid } : {}, phone = persona?.phone, height = Number(msg.params?.height);
  const refuse = (message: string) => ports.sendClient({ id: msg.id, error: { code: -32000, message }, ...via });
  if (!phone || !(height > 0 && height <= phone.height)) return refuse('This tab is no phone, or not of that height.');
  void ports.upCall('Emulation.setDeviceMetricsOverride', { ...phoneMetrics(phone), height }, sess.guestOf ?? sid)
    .then(() => ports.sendClient({ id: msg.id, result: {}, ...via }), error => refuse(String(error)));
}

/**
 * Whoever asks for a picture (the ledger's evidence, the `screenshot` tool, the challenge solvers, the live view), the
 * session that holds the identity takes it, so the page keeps its screen, and takes one after the other. False: the
 * asking session does it itself.
 */
export function captureByOwner(msg: { id: number; params?: Record<string, unknown> }, sid: string | undefined, sess: SessionState, ports: CapturePorts): boolean {
  const { targetId } = sess, params = msg.params ?? {};
  if (!targetId || !sid) return false;
  const take = async () => {
    // Whoever asked has given up and left while others were taking theirs.
    if (!ports.isSessionAlive(sid, sess)) return undefined;
    const data = await ports.app?.(targetId, params);
    // A tab the app does not own has no other owner here than the session that asks.
    return data === undefined ? await ports.upCall('Page.captureScreenshot', params, ports.app ? sid : sess.guestOf ?? sid, CAPTURE_TIMEOUT_MS) : { data };
  };
  const via = { sessionId: sid };
  void ports.owners.picture(targetId, take).then(result => { if (result) ports.sendClient({ id: msg.id, result, ...via }); }, error => ports.sendClient({ id: msg.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) }, ...via }));
  return true;
}
