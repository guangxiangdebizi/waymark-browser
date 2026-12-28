import type http from 'node:http';
import { goesDirect, hostMatches } from '../../core/hostPatterns.js';
import { redactProxyText, type ProxyPlan, type ProxyServer } from '../../profiles.js';

export type ConcreteProxy = Extract<ProxyServer, { kind: 'proxy' }>;

export const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'upgrade'
]);

export class UpstreamStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(redactProxyText(message));
    this.name = 'UpstreamStatusError';
    this.statusCode = statusCode;
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\./.test(h);
}

export function parseAuthority(raw: string | undefined): { host: string; port: number; formatted: string } | undefined {
  if (!raw || /[\s\r\n\0/@]/.test(raw)) return undefined;
  let host: string;
  let portStr: string;
  if (raw.startsWith('[')) {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(raw);
    if (!match) return undefined;
    host = match[1];
    portStr = match[2];
  } else {
    const colon = raw.indexOf(':');
    if (colon <= 0 || raw.indexOf(':', colon + 1) !== -1) return undefined;
    host = raw.slice(0, colon);
    portStr = raw.slice(colon + 1);
  }
  if (!/^\d+$/.test(portStr) || !host || host.length > 255) return undefined;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { host, port, formatted: host.includes(':') ? `[${host}]:${port}` : `${host}:${port}` };
}

export function parseForwardUrl(raw: string | undefined): { url: URL; host: string; port: number } | undefined {
  if (!raw || /[\r\n\0]/.test(raw)) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || host.length > 255) return undefined;
  const port = url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  return { url, host, port };
}

export function hasConflictingHostHeader(rawHeaders: string[]): boolean {
  let seen: string | undefined;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() !== 'host') continue;
    const value = rawHeaders[i + 1].trim().toLowerCase();
    if (seen !== undefined && seen !== value) return true;
    seen = value;
  }
  return false;
}

export function sanitizeForwardHeaders(rawHeaders: string[], targetHostHeader: string): http.OutgoingHttpHeaders | undefined {
  const drop = new Set(HOP_BY_HOP);
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() !== 'connection') continue;
    for (const token of rawHeaders[i + 1].split(',')) {
      const name = token.trim().toLowerCase();
      if (name) drop.add(name);
    }
  }
  const out: http.OutgoingHttpHeaders = {};
  let seenHost: string | undefined;
  let seenLength: string | undefined;
  let hasTransferEncoding = false;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const key = rawHeaders[i].toLowerCase();
    const value = rawHeaders[i + 1];
    if (!key || !/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(key) || /[\r\n\0]/.test(value)) return undefined;
    if (key === 'host') {
      const normalized = value.trim().toLowerCase();
      if (seenHost !== undefined && seenHost !== normalized) return undefined;
      seenHost = normalized;
      continue;
    }
    if (key === 'content-length') {
      const trimmed = value.trim();
      if (!/^\d+$/.test(trimmed) || (seenLength !== undefined && seenLength !== trimmed)) return undefined;
      seenLength = trimmed;
      out[key] = trimmed;
      continue;
    }
    if (key === 'transfer-encoding') hasTransferEncoding = true;
    if (drop.has(key)) continue;
    const prev = out[key];
    if (prev === undefined) out[key] = value;
    else if (key === 'cookie') out[key] = `${prev}; ${value}`;
    else out[key] = Array.isArray(prev) ? [...prev, value] : [String(prev), value];
  }
  if (hasTransferEncoding && seenLength !== undefined) return undefined;
  out.host = targetHostHeader;
  return out;
}

export function parsePacAnswerServer(answer: string): ProxyServer | undefined {
  const first = answer.split(';')[0]?.trim() ?? '';
  if (!first) return undefined;
  if (first.toUpperCase() === 'DIRECT') return { kind: 'direct' };
  const match = /^(PROXY|HTTPS|SOCKS5|SOCKS|SOCKS4)\s+(.+)$/i.exec(first);
  if (!match) return undefined;
  const parsed = parseAuthority(match[2].trim());
  if (!parsed) return undefined;
  const kw = match[1].toUpperCase();
  const scheme = kw === 'PROXY' ? 'http' : kw === 'HTTPS' ? 'https' : kw === 'SOCKS4' ? 'socks4' : 'socks5';
  return { kind: 'proxy', scheme, host: parsed.host.toLowerCase(), port: parsed.port };
}

/** The way to one host, or nothing when it is not known. "system" stands for what the system proxy says at that moment. */
export function resolveBridgeRoute(plan: ProxyPlan, host: string): ProxyServer | undefined {
  if (plan.direct && goesDirect(plan.direct, host)) return { kind: 'direct' };
  if (plan.mode === 'system') return { kind: 'system' };
  if (plan.mode === 'fixed') return plan.server;
  if (plan.mode === 'direct') return { kind: 'direct' };
  if (plan.mode !== 'pac') return undefined;
  for (const rule of plan.rules ?? []) {
    if (rule.match.some(pattern => hostMatches(pattern, host))) return rule.server;
  }
  if (isLoopbackHost(host)) return { kind: 'direct' };
  if (plan.fallback.kind === 'direct' || plan.fallback.kind === 'proxy') return plan.fallback;
  if (plan.fallback.kind === 'system') {
    const match = /var FALLBACK = ("(?:[^"\\]|\\.)*");/.exec(plan.script);
    if (match) {
      try { return parsePacAnswerServer(JSON.parse(match[1]) as string); } catch { return undefined; }
    }
  }
  return undefined;
}

export function basicAuthHeader(server: ConcreteProxy): string | undefined {
  if (!server.username && !server.password) return undefined;
  return `Basic ${Buffer.from(`${server.username ?? ''}:${server.password ?? ''}`, 'utf8').toString('base64')}`;
}
