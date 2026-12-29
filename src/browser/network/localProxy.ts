import http from 'node:http';
import { HOP_BY_HOP } from './proxyBridgeCodec.js';

/**
 * What the two proxies on this computer have in common: the bridge to a proxy of the person's own (ProxyBridge.ts) and the
 * entry of the pool (poolIngress.ts). In front of both is a browser that has to notice as little as possible of them.
 */

// Leave room for framing beside a 60 KiB browser field. Honour a larger Node setting.
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024;
export const HEADER_BYTES = Math.max(http.maxHeaderSize, DEFAULT_MAX_HEADER_BYTES);

/** The head of a request has a minute to come, as Node has it. Its body has no limit: Node would cut off an upload after five. */
export const proxyServer = (maxHeaderSize = HEADER_BYTES): http.Server => http.createServer({ maxHeaderSize, headersTimeout: 60_000, requestTimeout: 0 });

/** The headers of an answer without those that are about the connection it came over. */
export function responseHeaders(reply: http.IncomingMessage): http.OutgoingHttpHeaders {
  const drop = new Set(HOP_BY_HOP);
  for (const token of reply.headers.connection?.split(',') ?? []) drop.add(token.trim().toLowerCase());
  return Object.fromEntries(Object.entries(reply.headers).filter(([key]) => !drop.has(key)));
}
