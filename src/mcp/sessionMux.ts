import { randomUUID } from 'node:crypto';
import type { IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

type RpcId = string | number;
type WriteCb = (error?: Error | null) => void;
export type MuxTransport = Pick<StreamableHTTPServerTransport, 'handleRequest'>;
const idKey = (id: RpcId) => `${typeof id}:${String(id)}`;
const isRpcRequest = (v: unknown): v is Record<string, unknown> & { id: RpcId; method: string } =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v) && typeof (v as { method?: unknown }).method === 'string' &&
  (typeof (v as { id?: unknown }).id === 'string' || typeof (v as { id?: unknown }).id === 'number');
const toBuffer = (chunk: unknown, enc?: BufferEncoding): Buffer => Buffer.isBuffer(chunk) ? chunk :
  chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : Buffer.from(String(chunk), typeof enc === 'string' ? enc : 'utf8');

function prepareBody(body: unknown, inFlight: Set<string>) {
  const acquired: string[] = [], surrogates = new Map<string, RpcId>();
  const rewrite = (item: unknown): unknown => {
    if (!isRpcRequest(item)) return item;
    const key = idKey(item.id);
    if (!inFlight.has(key)) { inFlight.add(key); acquired.push(key); return item; }
    const surrogate = `__wm_mux_${randomUUID()}`;
    inFlight.add(idKey(surrogate)); acquired.push(idKey(surrogate));
    surrogates.set(surrogate, item.id);
    return { ...item, id: surrogate };
  };
  if (Array.isArray(body)) { const mapped = body.map(rewrite); return { body: surrogates.size ? mapped : body, acquired, surrogates }; }
  return { body: rewrite(body), acquired, surrogates };
}

function restoreIds(value: unknown, surrogates: Map<string, RpcId>): boolean {
  if (Array.isArray(value)) return value.reduce<boolean>((hit, item) => restoreIds(item, surrogates) || hit, false);
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (typeof record.id === 'string' && surrogates.has(record.id)) { record.id = surrogates.get(record.id)!; return true; }
  return false;
}

function rewriteSseLine(line: string, surrogates: Map<string, RpcId>): string {
  if (!line.startsWith('data:')) return line;
  const pad = line.startsWith('data: ') ? 6 : 5, raw = line.slice(pad);
  if (!raw.trim()) return line;
  try { const parsed = JSON.parse(raw); if (restoreIds(parsed, surrogates)) return `${line.slice(0, pad)}${JSON.stringify(parsed)}`; }
  catch { /* non-JSON SSE data passes through untouched */ }
  return line;
}

function drainSse(state: { buf: string }, surrogates: Map<string, RpcId>, flush: boolean): string {
  const text = state.buf;
  let out = '', start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) { out += rewriteSseLine(text.slice(start, i), surrogates) + '\n'; start = i + 1; }
    else if (ch === 13 && (i + 1 < text.length || flush)) {
      const crlf = i + 1 < text.length && text.charCodeAt(i + 1) === 10;
      out += rewriteSseLine(text.slice(start, i), surrogates) + (crlf ? '\r\n' : '\r');
      if (crlf) i++;
      start = i + 1;
    }
  }
  state.buf = text.slice(start);
  if (flush && state.buf) { out += rewriteSseLine(state.buf, surrogates); state.buf = ''; }
  return out;
}

function parseWriteHead(args: unknown[], fallbackType: string) {
  const status = Number(args[0]), statusMsg = typeof args[1] === 'string' ? args[1] : undefined;
  const raw = (statusMsg !== undefined ? args[2] : args[1]) as OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined;
  const headers: OutgoingHttpHeaders = {};
  if (Array.isArray(raw)) { for (let i = 0; i + 1 < raw.length; i += 2) headers[String(raw[i])] = raw[i + 1]; }
  else if (raw && typeof raw === 'object') Object.assign(headers, raw);
  let contentType = fallbackType;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-type') contentType = String(headers[key] ?? '');
    if (key.toLowerCase() === 'content-length') delete headers[key];
  }
  return { status, statusMsg, headers, contentType: contentType.toLowerCase() };
}

function attachResponseRewriter(res: ServerResponse, surrogates: Map<string, RpcId>): void {
  const origWriteHead = res.writeHead.bind(res), origWrite = res.write.bind(res), origEnd = res.end.bind(res), origFlush = res.flushHeaders.bind(res);
  let mode: 'raw' | 'json' | 'sse' = 'raw', jsonHead: ReturnType<typeof parseWriteHead> | undefined;
  const jsonChunks: Buffer[] = [], decoder = new StringDecoder('utf8'), sse = { buf: '' };
  const clearLen = () => { res.removeHeader('content-length'); (res as { _contentLength?: number | null })._contentLength = null; };
  const sendHead = (h: ReturnType<typeof parseWriteHead>) => h.statusMsg !== undefined ? origWriteHead(h.status, h.statusMsg, h.headers) : origWriteHead(h.status, h.headers);
  res.writeHead = ((...args: unknown[]) => {
    const parsed = parseWriteHead(args, String(res.getHeader('content-type') ?? ''));
    if (parsed.contentType.includes('application/json')) { mode = 'json'; jsonHead = parsed; clearLen(); return res; }
    if (parsed.contentType.includes('text/event-stream')) { mode = 'sse'; clearLen(); return sendHead(parsed); }
    mode = 'raw';
    return (origWriteHead as (...a: unknown[]) => ServerResponse)(...args);
  }) as ServerResponse['writeHead'];
  res.flushHeaders = (() => { if (mode !== 'json') origFlush(); }) as ServerResponse['flushHeaders'];
  res.write = ((chunk: unknown, encOrCb?: BufferEncoding | WriteCb, maybeCb?: WriteCb) => {
    const enc = typeof encOrCb === 'string' ? encOrCb : undefined, cb = typeof encOrCb === 'function' ? encOrCb : maybeCb;
    if (mode === 'json') { jsonChunks.push(toBuffer(chunk, enc)); cb?.(); return true; }
    if (mode === 'sse') { sse.buf += decoder.write(toBuffer(chunk, enc)); const out = drainSse(sse, surrogates, false); return out ? origWrite(out, 'utf8', cb) : (cb?.(), true); }
    return (origWrite as (...a: unknown[]) => boolean)(chunk, encOrCb, maybeCb);
  }) as ServerResponse['write'];
  res.end = ((...args: unknown[]) => {
    const chunk = typeof args[0] === 'function' ? undefined : args[0], enc = typeof args[1] === 'string' ? args[1] as BufferEncoding : undefined;
    const cb = (typeof args[0] === 'function' ? args[0] : typeof args[1] === 'function' ? args[1] : args[2]) as WriteCb | undefined;
    if (mode === 'json') {
      if (chunk !== undefined) jsonChunks.push(toBuffer(chunk, enc));
      let text = Buffer.concat(jsonChunks).toString('utf8');
      try { const parsed = JSON.parse(text); if (restoreIds(parsed, surrogates)) text = JSON.stringify(parsed); } catch { /* pass raw */ }
      const out = Buffer.from(text, 'utf8');
      clearLen();
      if (jsonHead) { jsonHead.headers['content-length'] = String(out.byteLength); sendHead(jsonHead); }
      return origEnd(out, cb);
    }
    if (mode === 'sse') {
      if (chunk !== undefined) sse.buf += decoder.write(toBuffer(chunk, enc));
      const out = drainSse((sse.buf += decoder.end(), sse), surrogates, true);
      return out ? origEnd(out, 'utf8', cb) : origEnd(cb);
    }
    return (origEnd as (...a: unknown[]) => ServerResponse)(...args);
  }) as ServerResponse['end'];
}

export function createSessionMux() {
  const flights = new WeakMap<MuxTransport, Set<string>>();
  return {
    async handle(transport: MuxTransport, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
      const inFlight = flights.get(transport) ?? (() => { const s = new Set<string>(); flights.set(transport, s); return s; })();
      const { body: nextBody, acquired, surrogates } = prepareBody(body, inFlight);
      let released = false;
      const release = () => { if (!released) { released = true; for (const key of acquired) inFlight.delete(key); } };
      if (acquired.length) { res.once('close', release); res.once('finish', release); }
      if (surrogates.size) attachResponseRewriter(res, surrogates);
      try { await transport.handleRequest(req, res, nextBody); } catch (err) { release(); throw err; }
    }
  };
}
const defaultMux = createSessionMux();
export const handleMuxedRequest = (transport: MuxTransport, req: IncomingMessage, res: ServerResponse, body: unknown) => defaultMux.handle(transport, req, res, body);
