import type { Body, ExchangeRow, Origin } from '../../audit/netlog/rows.js';

/** One request from its first event to its last (#196). DevTools tells it in up to eight events, some of them out of order. */
export interface Exchange {
  requestId: string;
  sid: string;
  startedAt: number;
  /** DevTools' own clock, in seconds, at the start. */
  clock: number;
  from: Origin;
  type: string;
  method: string;
  url: string;
  fragment?: string;
  isDocument: boolean;
  frame?: string;
  /** The frame it is for and the document that asked, as DevTools names them. */
  frameId?: string;
  loader?: string;
  by?: string;
  headers: Record<string, unknown>;
  body?: Buffer;
  bodySize?: number;
  hasBody?: boolean;
  target?: string;
  visit?: string;
  status?: number;
  mime?: string;
  protocol?: string;
  ip?: string;
  received?: Record<string, unknown>;
  cached?: ExchangeRow['cached'];
  /** The browser announced the headers as they went over the wire; they can come last. */
  wantsMore?: boolean;
  gotMore?: boolean;
  bytes?: number;
  ms?: number;
  error?: string;
  leaving?: boolean;
  /** Its row is written although its end has not been told. */
  noted?: { id: string; written: Promise<void> };
  /** What the page sent, stored once. */
  sentAs?: Promise<Body | undefined>;
  /** WebSocket only. */
  rowId?: string;
  sentFrames?: [number, number];
  receivedFrames?: [number, number];
}

/** What a page loads to look like something. Their addresses, sizes and times say enough. */
const STATIC = new Set(['Image', 'Media', 'Font', 'Stylesheet', 'Script', 'TextTrack', 'Manifest', 'Prefetch']);
export const isStatic = (type: string): boolean => STATIC.has(type);

const NETWORK = /^(?:https?|wss?):/i;
export const isNetwork = (url: unknown): url is string => typeof url === 'string' && NETWORK.test(url);

/** `url:line` of the script that asked, without its query. */
function initiatorOf(initiator: any): string | undefined {
  let stack = initiator?.stack;
  while (stack && !stack.callFrames?.length) stack = stack.parent;
  const place = stack?.callFrames.find((frame: { url?: string }) => frame.url) ?? (initiator?.url ? { url: initiator.url, lineNumber: initiator.lineNumber } : undefined);
  if (!place) return undefined;
  return `${String(place.url).split(/[?#]/)[0].slice(0, 300)}${place.lineNumber === undefined ? '' : `:${place.lineNumber + 1}`}`;
}

export function postData(request: any): Pick<Exchange, 'body' | 'hasBody'> {
  if (!request.hasPostData && request.postData === undefined) return {};
  const parts = (request.postDataEntries as Array<{ bytes?: string }> | undefined)?.map(entry => entry.bytes).filter((bytes): bytes is string => bytes !== undefined);
  const body = parts?.length ? Buffer.concat(parts.map(bytes => Buffer.from(bytes, 'base64'))) : typeof request.postData === 'string' ? Buffer.from(request.postData) : undefined;
  return { hasBody: true, ...(body ? { body } : {}) };
}

export function startExchange(sid: string, from: Origin, params: any, place: { target?: string; visit?: string }): Exchange {
  const { request } = params;
  return {
    requestId: params.requestId, sid, from, startedAt: Math.round((params.wallTime ?? Date.now() / 1000) * 1000), clock: params.timestamp ?? 0,
    type: params.type ?? 'Other', method: request.method, url: request.url, ...(request.urlFragment ? { fragment: request.urlFragment } : {}),
    isDocument: params.type === 'Document', ...(params.frameId ? { frameId: params.frameId } : {}), ...(params.loaderId ? { loader: params.loaderId } : {}), headers: request.headers ?? {}, ...postData(request), ...(initiatorOf(params.initiator) ? { by: initiatorOf(params.initiator) } : {}), ...place
  };
}

export function takeResponse(exchange: Exchange, response: any, type?: string): void {
  if (type) exchange.type = type;
  exchange.status = response.status;
  exchange.mime = response.mimeType || undefined;
  exchange.protocol = response.protocol;
  exchange.ip = response.remoteIPAddress || undefined;
  // The headers over the wire (responseReceivedExtraInfo) have the cookies and may be there already.
  exchange.received ??= response.headers;
  if (response.fromServiceWorker) exchange.cached = 'service_worker';
  else if (response.fromDiskCache || response.fromPrefetchCache) exchange.cached = 'browser';
}

/** Header value whatever the case of its name. */
export function header(headers: Record<string, unknown> | undefined, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers ?? {})) if (key.toLowerCase() === name) return String(value);
  return undefined;
}
