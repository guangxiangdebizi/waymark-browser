import type { Session } from 'electron';
import { blocksLoopback, isOwnLoopbackPort, ownLoopbackPort } from '../core/auth/loopbackGuard.js';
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

const LOOPBACK_URLS = ['http', 'https', 'ws', 'wss'].flatMap(scheme =>
  ['localhost', '*.localhost', '127.0.0.1', '0.0.0.0', '[::1]', '[::]'].map(host => `${scheme}://${host}/*`));

/** The loopback guard of a profile's session. Redirects come here again, so a public address that leads to a port is caught. */
export function guardLoopback(store: Session, config: AppConfig): void {
  ownLoopbackPort(config.server.port);
  const { blockLoopback, allowLoopbackPorts } = config.network ?? {};
  const policy = { own: isOwnLoopbackPort, blockAll: blockLoopback, allowPorts: allowLoopbackPorts };
  store.webRequest.onBeforeRequest(blockLoopback ? { urls: ['<all_urls>'] } : { urls: LOOPBACK_URLS }, (details, callback) => {
    let initiator: string | undefined;
    // For a frame's own document the page around it asked.
    try { initiator = (details.resourceType === 'subFrame' ? details.frame?.parent : details.frame)?.origin; } catch { /* the frame is gone */ }
    callback({ cancel: blocksLoopback({ url: details.url, initiator, mainFrame: details.resourceType === 'mainFrame' }, policy) });
  });
}
