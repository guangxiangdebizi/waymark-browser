import type { Session, WebContents } from 'electron';
import { blocksLoopback, isOwnLoopbackPort, loopbackPort, ownLoopbackPort } from '../core/auth/loopbackGuard.js';
import { ownAuthorization } from '../core/auth/masterToken.js';
import type { AppConfig } from '../types.js';

/** Whoever asks is the window on this computer, or a console that is open in it (http/instancesApi.ts). */
const IN_WINDOW = { 'x-waymark-window': '1' };

/** Headers of the shell's own requests to its server: the master token where one exists (#112). */
export function ownHeaders(port: number, json = false): Record<string, string> {
  const authorization = ownAuthorization(port);
  return { ...IN_WINDOW, ...(json ? { 'content-type': 'application/json' } : {}), ...(authorization ? { authorization } : {}) };
}

/**
 * The console windows load over HTTP like any page, so their session adds the token; no web page shares that session. The
 * console of another Waymark of this computer may be open in it, too, and that one gets no token of this one.
 */
export function authorizeOwnPages(store: Session, server: AppConfig['server']): void {
  const host = `${server.host.includes(':') ? `[${server.host}]` : server.host}:${server.port}`;
  store.webRequest.onBeforeSendHeaders({ urls: [`http://${host}/*`, 'http://127.0.0.1/*'] }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, ...(new URL(details.url).host === host ? ownHeaders(server.port) : IN_WINDOW) } });
  });
}

/**
 * Waymark's own windows load nothing from the network (#508): whatever a site puts into them, a picture, a font, a frame,
 * would be asked for past the proxy of the account it belongs to, and in the name of this computer. They need their own files,
 * and the servers of the Waymarks on this computer.
 */
export function keepOffNetwork(ui: Session, server: Pick<AppConfig['server'], 'host'>): void {
  const own = (address: string): boolean => {
    if (!/^(?:https?|wss?|ftp):/i.test(address) || loopbackPort(address) !== undefined) return true;
    try { return new URL(address).hostname.replace(/^\[|\]$/g, '') === server.host; } catch { return false; }
  };
  ui.webRequest.onBeforeRequest(({ url }, callback) => callback({ cancel: !own(url) }));
}

/**
 * The loopback guard of a profile's session. Redirects come here again, so a public address that leads to a port is
 * caught. The document of a tab is asked for once the tab is `ready`: one that a page opened loads by itself.
 */
export function guardLoopback(store: Session, config: AppConfig, ready: (tab: WebContents) => Promise<void> = async () => undefined): void {
  ownLoopbackPort(config.server.port);
  const { blockLoopback, allowLoopbackPorts } = config.network ?? {};
  const policy = { own: isOwnLoopbackPort, blockAll: blockLoopback, allowPorts: allowLoopbackPorts };
  store.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const { resourceType, webContents, referrer } = details;
    if (resourceType === 'mainFrame') { void (webContents ? ready(webContents) : Promise.resolve()).then(() => callback({})); return; }
    callback({ cancel: blocksLoopback({ url: details.url, get initiator() {
      // For a frame's own document the page around it asked.
      // The icon of a tab has no frame, and names its page (siteIcons.ts).
      try { return (resourceType === 'subFrame' ? details.frame?.parent : details.frame)?.origin ?? (referrer || undefined); } catch { return undefined; /* the frame is gone */ }
    } }, policy) });
  });
}
