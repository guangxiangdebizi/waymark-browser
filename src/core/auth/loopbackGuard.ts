import { isIPv4 } from 'node:net';

/**
 * Keeps web pages in Waymark's tabs away from the ports of this computer (#112). The server refuses their requests by
 * itself (webOrigin.ts); this stops them before they connect, so a page cannot even tell that a port answers.
 *
 * Waymark's own ports (control plane, proxy bridges, DevTools) are closed to every page and nothing opens them.
 * Everything else on loopback stays reachable unless the owner sets `network.blockLoopback`: sites talk to helper apps
 * and dev servers of this computer today.
 */
export interface LoopbackPolicy {
  /** Whether a port belongs to this Waymark. */
  own(port: number): boolean;
  blockAll?: boolean;
  allowPorts?: readonly number[];
}

export interface LoopbackRequest {
  url: string;
  /** Origin of the page that asks, when the browser says. */
  initiator?: string;
  /** The tab itself goes there: a person or an agent decided it, and the answer replaces the page that asked. */
  mainFrame?: boolean;
}

const DEFAULT_PORTS: Readonly<Record<string, number>> = { 'http:': 80, 'ws:': 80, 'https:': 443, 'wss:': 443 };

/** The port when an address names this computer, however it is written; the URL parser has already unified 127.1 or 0x7f000001. */
export function loopbackPort(raw: string): number | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (!Object.hasOwn(DEFAULT_PORTS, url.protocol)) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const name = host === 'localhost' || host.endsWith('.localhost');
  // Connecting to the unspecified address reaches this computer too.
  const ipv4 = isIPv4(host) && (host.startsWith('127.') || host === '0.0.0.0');
  const ipv6 = host === '[::1]' || host === '[::]' || host === '[::ffff:0:0]' || /^\[::ffff:7f[0-9a-f]{2}:/.test(host);
  return name || ipv4 || ipv6 ? Number(url.port) || DEFAULT_PORTS[url.protocol] : undefined;
}

export function blocksLoopback(request: LoopbackRequest, policy: LoopbackPolicy): boolean {
  if (request.mainFrame) return false;
  const port = loopbackPort(request.url);
  if (port === undefined) return false;
  const from = request.initiator === undefined ? undefined : loopbackPort(request.initiator);
  // Waymark's console, or a proxy page, loading its own parts.
  if (from === port) return false;
  if (policy.own(port)) return true;
  // A page of this computer (a dev server and its API) is not a page from elsewhere.
  return Boolean(policy.blockAll) && from === undefined && !policy.allowPorts?.includes(port);
}

const owned = new Map<number, number>();
/** Note a port this process listens on, or its browser does; the returned function forgets it. */
export function ownLoopbackPort(port: number): () => void {
  owned.set(port, (owned.get(port) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = (owned.get(port) ?? 1) - 1;
    if (left > 0) owned.set(port, left); else owned.delete(port);
  };
}
export const isOwnLoopbackPort = (port: number): boolean => owned.has(port);
