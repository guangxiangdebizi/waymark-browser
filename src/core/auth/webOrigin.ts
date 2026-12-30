import { isIP } from 'node:net';

/**
 * Requests only a web page can make are refused, whoever the page belongs to and with or without tokens (#112): the
 * console is same-origin, and programs on this computer send neither `Origin` nor `Sec-Fetch-Site`. A page reaches a
 * loopback port in three ways: a request of its own (Origin, or `Sec-Fetch-Site: cross-site` where a browser leaves
 * Origin out, as for images and frames), a WebSocket handshake (Origin), and a name of its own that resolves to
 * 127.0.0.1 (the Host header is then that name).
 */
export interface WebRequestFacts {
  method: string;
  path: string;
  host?: string;
  /** The Host header the listener expects, e.g. `127.0.0.1:9510`. */
  ownHost: string;
  origin?: string;
  fetchSite?: string;
  fetchMode?: string;
  fetchDest?: string;
}

/** Health probes may use the name localhost: a supervisor that got a 403 there would report a dead Waymark. */
const PROBES = new Set(['/health', '/healthz', '/readyz']);
const FOREIGN_SITES = new Set(['cross-site', 'same-site']);
const isEndpoint = (path: string) => /^\/(?:api|mcp)(?:\/|$)/.test(path) || PROBES.has(path);

export type WebRefusal = { kind: 'host' | 'origin'; error: string };

export function refuseWebRequest(facts: WebRequestFacts): WebRefusal | undefined {
  const { path, host, ownHost, origin, fetchSite } = facts;
  if (host !== ownHost && !(PROBES.has(path) && host === `localhost:${ownHost.slice(ownHost.lastIndexOf(':') + 1)}`)) {
    return { kind: 'host', error: `Unexpected Host for loopback service. Use http://${ownHost}` };
  }
  const foreign = origin !== undefined ? origin !== `http://${ownHost}` : FOREIGN_SITES.has(fetchSite ?? '');
  if (!foreign) return undefined;
  // Following a link to the console is a person's step: the page that holds the link neither reads nor frames it.
  if (origin === undefined && facts.method === 'GET' && facts.fetchMode === 'navigate' && facts.fetchDest === 'document' && !isEndpoint(path)) return undefined;
  return { kind: 'origin', error: path === '/mcp' ? 'Cross-origin MCP request refused' : 'Cross-origin cockpit request refused' };
}

/** Whether an address is a name somebody could point at this computer. Of `localhost` and of numbers nobody can, and a browser always sends one. */
function pointable(host = 'localhost'): boolean {
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return name.toLowerCase() !== 'localhost' && !isIP(name);
}

/**
 * For a port that has nothing for any page, such as DevTools. Chrome itself refuses there an `Origin` and a `Host` that
 * is a name; whoever stands in front of it and asks it in words of their own has to refuse them in its place. The port in
 * `Host` may be another one: a program on another computer comes through a tunnel. The port's own address as the origin
 * is no page's, because no page comes from there: some WebSocket clients, such as Python's websocket-client, send it.
 */
export function sentByPage({ host, origin, 'sec-fetch-site': site }: { host?: string; origin?: string; 'sec-fetch-site'?: string | string[] }): boolean {
  return pointable(host) || origin !== undefined && origin !== `http://${host}` || FOREIGN_SITES.has(String(site));
}
