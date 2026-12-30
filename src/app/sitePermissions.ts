import type { MediaAccessPermissionRequest, Session, WebContents } from 'electron';
import type { SitePermission, SitePermissions } from '../core/sitePermissions.js';

/** What Chrome asks a person for, by Electron's names. Cameras and microphones have one name there and are told apart below. */
const ASKED: Readonly<Record<string, SitePermission>> = {
  geolocation: 'location', 'geolocation-approximate': 'location', notifications: 'notifications', 'clipboard-read': 'clipboard', midi: 'midi', midiSysex: 'midi',
  'window-management': 'screens', 'idle-detection': 'presence', 'local-network': 'network', 'local-network-access': 'network', 'loopback-network': 'network', fileSystem: 'files'
};
/** Chrome gives these without a question: the page had to be pressed first, or it has a box of its own, or nothing of the person's is in it. */
const FREE = new Set(['fullscreen', 'pointerLock', 'keyboardLock', 'clipboard-sanitized-write', 'mediaKeySystem', 'screen-wake-lock', 'persistent-storage', 'sensors',
  'background-sync', 'background-fetch', 'payment-handler', 'storage-access', 'top-level-storage-access', 'speaker-selection', 'display-capture']);
/** Never given: fullscreen without a press, reading the clipboard in the old way, and the list of fonts, for which Electron has this check and no request, so nobody could be asked. */
const CLOSED = new Set(['automatic-fullscreen', 'deprecated-sync-clipboard-read', 'local-fonts']);

export interface Question { site: string; permissions: SitePermission[] }
export interface PermissionGuardDeps {
  answers: SitePermissions;
  /** The person's word on the tab; undefined when nobody could be asked. `known`: the answer may have been given in another tab meanwhile. */
  ask(tabId: number, question: Question, known: () => boolean | undefined, signal: AbortSignal): Promise<boolean | undefined>;
  external(contents: WebContents | null, url: string | undefined): boolean;
  decided(question: Question & { allowed: boolean; by: 'person' | 'nobody' }): void;
}

const siteOf = (address: string | undefined): string | undefined => { try { const { origin } = new URL(address ?? ''); return origin === 'null' ? undefined : origin; } catch { return undefined; } };
const kindOf = (type: string | undefined): SitePermission => type === 'video' ? 'camera' : 'microphone';

/**
 * What the sites of a profile's tabs may use of this computer (#477). As in Chrome a person is asked once for each site
 * and thing, in the name of the page in the tab: a frame only gets as far as this with that page's leave. Where nobody
 * can be asked the site gets a no, and that one is not kept.
 */
export function guardPermissions(store: Session, deps: PermissionGuardDeps): void {
  const { answers } = deps;
  /** Given, refused, or still open. */
  const known = ({ site, permissions }: Question): boolean | undefined => {
    const said = permissions.map(permission => answers.answer(site, permission));
    return said.includes(false) ? false : said.includes(undefined) ? undefined : true;
  };
  const open = new Map<string, Promise<boolean>>();

  async function decide(contents: WebContents, wanted: Question): Promise<boolean> {
    const before = known(wanted);
    if (before !== undefined) return before;
    const question = { ...wanted, permissions: wanted.permissions.filter(permission => answers.answer(wanted.site, permission) === undefined) };
    const key = [contents.id, question.site, ...question.permissions].join(' '), under = open.get(key);
    if (under) return under;
    const gone = new AbortController(), leave = () => gone.abort();
    contents.once('did-navigate', leave);
    contents.once('destroyed', leave);
    const work = (async () => {
      const said = await deps.ask(contents.id, question, () => known(question), gone.signal);
      if (gone.signal.aborted) return false;
      if (said !== undefined && known(question) === undefined) answers.keep(question.site, question.permissions, said);
      deps.decided({ ...question, allowed: said ?? false, by: said === undefined ? 'nobody' : 'person' });
      return said ?? false;
    })().finally(() => { open.delete(key); if (!contents.isDestroyed()) { contents.off('did-navigate', leave); contents.off('destroyed', leave); } });
    open.set(key, work);
    return work;
  }

  store.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission === 'openExternal') return callback(deps.external(contents, 'externalURL' in details ? details.externalURL : undefined));
    if (FREE.has(permission)) return callback(true);
    const site = siteOf(contents.getURL()), { mediaTypes = [] } = details as MediaAccessPermissionRequest;
    const permissions = permission === 'media' ? (mediaTypes.length ? mediaTypes : ['video', 'audio']).map(kindOf) : ASKED[permission] ? [ASKED[permission]] : [];
    if (!site || !permissions.length) return callback(false);
    void decide(contents, { site, permissions }).then(callback, () => callback(false));
  });

  // Electron can only say yes or no here, where Chrome says "ask". A site that hears no never asks, so an open question is a
  // yes, except where this word alone hands something out: the names of cameras and microphones, and the list of fonts.
  store.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (CLOSED.has(permission)) return false;
    const wanted = permission === 'media' ? kindOf(details.mediaType) : permission === 'speaker-selection' ? 'microphone' : ASKED[permission];
    if (!wanted) return true;
    const site = siteOf(contents?.getURL() || details.embeddingOrigin || origin), handsOut = permission === 'speaker-selection' || Boolean(details.securityOrigin);
    return (site ? answers.answer(site, wanted) : false) ?? !handsOut;
  });
}
