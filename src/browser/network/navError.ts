import { PROXY_ERRORS } from '../../profiles.js';

/**
 * Typed navigation failures (issue #9). A failure is placed on the layer of the network path that failed, using only
 * protocol facts: Chromium's net::ERR_* code (Firefox NS_ERROR_* codes are mapped to their Chromium equivalents), the
 * HTTP status of the committed document, whether the document committed, and whether the route goes through a proxy.
 * No site names and no page wording take part.
 *
 * egressSuspect says whether the failure implicates the egress (the proxy or pool node the profile leaves through):
 * a site that answers with any HTTP status proves the tunnel works, and a timeout after the document committed is the
 * page's own slowness.
 */
export type NavFailureLayer = 'proxy' | 'tls' | 'dns' | 'connect' | 'http' | 'page';
export interface TypedNavFailure { layer: NavFailureLayer; netError: string; httpStatus?: number; retryable: boolean; egressSuspect: boolean }
export interface NavFailureContext { httpStatus?: number; committed?: boolean; viaProxy?: boolean }

/** Firefox / Gecko network codes that have an exact Chromium counterpart. */
const GECKO_CODES: Readonly<Record<string, string>> = {
  NS_ERROR_PROXY_CONNECTION_REFUSED: 'ERR_PROXY_CONNECTION_FAILED',
  NS_ERROR_UNKNOWN_PROXY_HOST: 'ERR_PROXY_CONNECTION_FAILED',
  NS_ERROR_PROXY_AUTHENTICATION_FAILED: 'ERR_PROXY_AUTH_REQUESTED',
  NS_ERROR_PROXY_BAD_GATEWAY: 'ERR_TUNNEL_CONNECTION_FAILED',
  NS_ERROR_PROXY_GATEWAY_TIMEOUT: 'ERR_TUNNEL_CONNECTION_FAILED',
  NS_ERROR_UNKNOWN_HOST: 'ERR_NAME_NOT_RESOLVED',
  NS_ERROR_CONNECTION_REFUSED: 'ERR_CONNECTION_REFUSED',
  NS_ERROR_NET_RESET: 'ERR_CONNECTION_RESET',
  NS_ERROR_NET_INTERRUPT: 'ERR_CONNECTION_CLOSED',
  NS_ERROR_NET_TIMEOUT: 'ERR_TIMED_OUT',
  NS_ERROR_OFFLINE: 'ERR_INTERNET_DISCONNECTED',
  NS_ERROR_ABORT: 'ERR_ABORTED',
  SSL_ERROR_UNKNOWN: 'ERR_SSL_PROTOCOL_ERROR'
};

const PROXY_FAMILY = /^ERR_(?:PROXY_|SOCKS_|MANDATORY_PROXY_|HTTPS_PROXY_|TUNNEL_CONNECTION_FAILED$|NO_SUPPORTED_PROXIES$)/;
// A connection abort is a transport failure, unlike ERR_ABORTED (navigation cancellation).
const SOCKET_DROP = new Set(['ERR_EMPTY_RESPONSE', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_ABORTED', 'ERR_SOCKET_NOT_CONNECTED']);
const TLS_FAMILY = /^ERR_(?:SSL_|TLS_|CERT_|BAD_SSL_|INSECURE_RESPONSE$)/;
const DNS_FAMILY = /^ERR_(?:NAME_NOT_RESOLVED$|NAME_RESOLUTION_FAILED$|DNS_|ICANN_NAME_COLLISION$)/;
const CONNECT_FAMILY = /^ERR_(?:CONNECTION_|ADDRESS_UNREACHABLE$|ADDRESS_INVALID$|NETWORK_|INTERNET_DISCONNECTED$|TIMED_OUT$|EMPTY_RESPONSE$|SOCKET_NOT_CONNECTED$)/;

/** The protocol code in an error: net::ERR_*, a Gecko NS_ERROR_* (mapped), or ERR_TIMED_OUT for a Playwright timeout. */
export function netErrorOf(error: unknown): string | undefined {
  const text = error instanceof Error ? `${error.name} ${error.message}` : typeof error === 'string' ? error : '';
  const chromium = /\b(ERR_[A-Z0-9_]+)\b/.exec(text)?.[1];
  if (chromium) return chromium;
  const gecko = /\b((?:NS_ERROR|SSL_ERROR)_[A-Z0-9_]+)\b/.exec(text)?.[1];
  if (gecko) return GECKO_CODES[gecko] ?? (gecko.startsWith('SSL_ERROR_') ? 'ERR_SSL_PROTOCOL_ERROR' : gecko);
  if (error instanceof Error && error.name === 'TimeoutError') return 'ERR_TIMED_OUT';
  return undefined;
}

function httpFailure(status: number): TypedNavFailure {
  if (status === 407) return { layer: 'proxy', netError: 'HTTP_407', httpStatus: 407, retryable: false, egressSuspect: true };
  return { layer: 'http', netError: `HTTP_${status}`, httpStatus: status, retryable: status >= 500 || status === 429, egressSuspect: false };
}

/** Place a navigation failure (a thrown error, or a committed document with an HTTP error status) on its layer. */
export function classifyNavigationFailure(error: unknown, ctx: NavFailureContext = {}): TypedNavFailure {
  const status = ctx.httpStatus;
  if (status !== undefined && status >= 400) return httpFailure(status);
  const netError = netErrorOf(error) ?? 'ERR_FAILED';
  const viaProxy = Boolean(ctx.viaProxy), committed = Boolean(ctx.committed);
  if (PROXY_ERRORS.test(netError) || PROXY_FAMILY.test(netError)) return { layer: 'proxy', netError, retryable: !/AUTH/.test(netError), egressSuspect: true };
  if (viaProxy && !committed && SOCKET_DROP.has(netError)) return { layer: 'proxy', netError, retryable: true, egressSuspect: true };
  if (TLS_FAMILY.test(netError)) return { layer: 'tls', netError, retryable: true, egressSuspect: true };
  if (DNS_FAMILY.test(netError)) return { layer: 'dns', netError, retryable: true, egressSuspect: viaProxy };
  if (!committed && CONNECT_FAMILY.test(netError)) {
    return { layer: viaProxy && netError === 'ERR_TIMED_OUT' ? 'proxy' : 'connect', netError, retryable: true, egressSuspect: true };
  }
  return { layer: 'page', netError, retryable: netError === 'ERR_TIMED_OUT', egressSuspect: false };
}

/** The typed fields as attached to a NAVIGATION_FAILED / TIMEOUT error and to the `navigate` ledger entry. */
export function navFailureFields(failure: TypedNavFailure): Record<string, unknown> {
  const { layer, netError, httpStatus, retryable, egressSuspect } = failure;
  return { layer, netError, ...(httpStatus ? { httpStatus } : {}), retryable, egressSuspect };
}

// The navigation code classifies a failure once, where it knows whether the document committed; later handlers (the
// error builders of newPage and navigate) look the result up instead of guessing from the message again.
const tagged = new WeakMap<object, TypedNavFailure>();
export function tagNavFailure(error: unknown, failure: TypedNavFailure): void {
  if (error && typeof error === 'object') tagged.set(error, failure);
}
export function navFailureOf(error: unknown): TypedNavFailure | undefined {
  return error && typeof error === 'object' ? tagged.get(error) : undefined;
}
