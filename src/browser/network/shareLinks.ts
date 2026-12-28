import { createHash } from 'node:crypto';

/**
 * One share link as a Clash proxy. There is no standard for these links; the forms here are the ones that v2rayN,
 * Shadowrocket and the providers write. What Waymark cannot read is undefined, never an error: one malformed line must not
 * expose credentials or discard the valid nodes around it.
 */
type Proxy = Record<string, unknown>;
/** What a link asks for besides server and key. Whatever nobody here asked after is named, as the node may need it (#391). */
class Asked {
  private readonly heard = new Set<string>();
  constructor(private readonly said: ReadonlyMap<string, string>) {}
  get(key: string): string | undefined { this.heard.add(key); return this.said.get(key); }
  /** The first of several names that programs give the same thing. */
  any(...keys: string[]): string | undefined { return keys.map(key => this.get(key)).find(Boolean); }
  on(...keys: string[]): boolean { return /^(?:1|true)$/i.test(this.any(...keys) ?? ''); }
  /** Without those that say nothing, and those about the program the link was written for. */
  left(): string[] { return [...this.said].filter(([key, value]) => !this.heard.has(key) && !NOTHING.test(value) && !LOCAL.has(key.toLowerCase())).map(([key]) => key); }
}
const NOTHING = /^(?:|none|0|false|auto|null|undefined)$/i;
const LOCAL = new Set(['remark', 'remarks', 'group', 'udp', 'tfo', 'fast-open', 'fastopen', 'spx', 'v', 'allowedips', 'allowed-ips', 'udp-over-tcp', 'uot', 'mux']);
interface Link { text: string; url: URL; scheme: string; user: string; pass: string; query: Asked; at: { name: string; server: string; port: string | number } }

const from64 = (value: string) => Buffer.from(value, 'base64url').toString('utf8');
const DEFAULT_PORT: Record<string, number> = { http: 80, https: 443 };
/** What links call a transport and what the core calls it. */
const NETWORKS: Record<string, string> = { raw: 'tcp', splithttp: 'xhttp', httpupgrade: 'ws', http: 'h2' };

/** What Xray calls the options of XHTTP (`extra` of a link) and what the core calls them. */
const XHTTP: Record<string, string> = {
  xPaddingBytes: 'x-padding-bytes', xPaddingObfsMode: 'x-padding-obfs-mode', xPaddingKey: 'x-padding-key', xPaddingHeader: 'x-padding-header', xPaddingPlacement: 'x-padding-placement', xPaddingMethod: 'x-padding-method',
  uplinkHTTPMethod: 'uplink-http-method', uplinkDataPlacement: 'uplink-data-placement', uplinkDataKey: 'uplink-data-key', uplinkChunkSize: 'uplink-chunk-size', sessionPlacement: 'session-placement', sessionKey: 'session-key',
  seqPlacement: 'seq-placement', seqKey: 'seq-key', noGRPCHeader: 'no-grpc-header', scMaxEachPostBytes: 'sc-max-each-post-bytes', scMinPostsIntervalMs: 'sc-min-posts-interval-ms', headers: 'headers', host: 'host', path: 'path', mode: 'mode'
};
const XMUX: Record<string, string> = { maxConcurrency: 'max-concurrency', maxConnections: 'max-connections', cMaxReuseTimes: 'c-max-reuse-times', hMaxRequestTimes: 'h-max-request-times', hMaxReusableSecs: 'h-max-reusable-secs', hKeepAlivePeriod: 'h-keep-alive-period' };
/** They are about the server, which reads them itself. */
const SERVERS = new Set(['noSSEHeader', 'scMaxBufferedPosts', 'scStreamUpServerSecs', 'serverMaxHeaderBytes']);
/** A range stands there as "100-1000", as a number or as its two ends. */
const ranged = (value: unknown) => value && typeof value === 'object' && 'from' in value && 'to' in value ? `${value.from}-${value.to}` : value;

/** `extra` of an XHTTP link, and by name what of it the core has no word for, such as a second server for downloads. */
function xhttpExtra(text: string | undefined, ignored: string[]): Proxy {
  if (!text) return {};
  let extra: unknown;
  try { extra = JSON.parse(text); } catch { /* named below */ }
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) { ignored.push('extra'); return {}; }
  const put = (from: object, names: Record<string, string>, of: string) => Object.fromEntries(Object.entries(from).flatMap(([key, value]) => {
    if (names[key]) return [[names[key], ranged(value)]];
    if (!SERVERS.has(key) && key !== 'xmux') ignored.push(of + key);
    return [];
  }));
  const { xmux } = extra as { xmux?: unknown };
  return { ...put(extra, XHTTP, 'extra.'), ...(xmux && typeof xmux === 'object' ? { 'reuse-settings': put(xmux, XMUX, 'extra.xmux.') } : {}) };
}

/** The options of the transport below TLS, from a link's `path`, `host` and the like. */
function transport(type: string, path: string | null | undefined, host: string | null | undefined, query?: Asked, ignored: string[] = []): Proxy {
  const network = NETWORKS[type] ?? type, headers = host ? { headers: { Host: host } } : {};
  if (network === 'ws') return { network, 'ws-opts': { path: path || '/', ...headers, ...(type === 'httpupgrade' ? { 'v2ray-http-upgrade': true } : {}) } };
  if (network === 'grpc') return { network, 'grpc-opts': { 'grpc-service-name': query?.get('serviceName') ?? path ?? '' } };
  if (network === 'h2') return { network, 'h2-opts': { path: path || '/', ...(host ? { host: host.split(',') } : {}) } };
  if (network === 'xhttp') return { network, 'xhttp-opts': { path: '/', ...xhttpExtra(query?.get('extra'), ignored), ...(path ? { path } : {}), ...(host ? { host } : {}), ...(query?.get('mode') ? { mode: query.get('mode') } : {}) } };
  return { network };
}

const listed = (text: string | undefined) => { const items = text?.split(',').filter(Boolean); return items?.length ? items : undefined; };
/** The link asks that nobody checks the certificate of the server. Whether that is granted is not decided here (subscriptions.ts). */
const unchecked = (query: Asked): Proxy => query.on('insecure', 'allowInsecure', 'allow_insecure', 'skip-cert-verify') ? { 'skip-cert-verify': true } : {};

function tlsOf(query: Asked, always = false): Proxy {
  const security = query.get('security'), name = query.any('sni', 'peer');
  return {
    tls: always || security === 'tls' || security === 'reality', sni: name, servername: name, 'client-fingerprint': query.get('fp') || undefined, alpn: listed(query.get('alpn')), ...unchecked(query),
    ...(security === 'reality' ? { 'reality-opts': { 'public-key': query.get('pbk'), 'short-id': query.get('sid') || '' } } : {})
  };
}

function vmess(line: string): { proxy: Proxy; ignored: string[] } {
  const data = JSON.parse(from64(line.slice('vmess://'.length))), ignored: string[] = [];
  const query = new Asked(new Map(Object.entries(data as object).map(([key, value]) => [key, String(value ?? '')])));
  for (const key of ['ps', 'add', 'port', 'id', 'aid', 'scy', 'net', 'path', 'host', 'tls', 'sni', 'fp']) query.get(key);
  const proxy = { name: data.ps, type: 'vmess', server: data.add, port: data.port, uuid: data.id, alterId: Number(data.aid ?? 0), cipher: data.scy || 'auto',
    tls: data.tls === 'tls', servername: data.sni || data.host, 'client-fingerprint': data.fp || undefined, alpn: listed(query.get('alpn')), ...unchecked(query), ...transport(data.net || 'tcp', data.path, data.host, undefined, ignored) };
  // For gRPC and the like it is the mode, and "gun" is the only one there is.
  return { proxy, ignored: [...query.left().filter(key => key !== 'type' || data.type !== 'gun'), ...ignored] };
}

function shadowsocks({ user, pass, query, at }: Link): Proxy | undefined {
  const pair = pass ? `${user}:${pass}` : from64(user), sep = pair.indexOf(':');
  if (sep < 1) return undefined;
  const [plugin, ...flags] = (query.get('plugin') ?? '').split(';');
  const pluginName = plugin === 'obfs-local' || plugin === 'simple-obfs' ? 'obfs' : plugin;
  // A word alone, such as `tls` of the V2Ray plugin, switches something on.
  const pluginOptions = Object.fromEntries(flags.filter(Boolean).map(item => {
    const [key, val] = item.split(/=(.*)/s, 2);
    return [key === 'obfs' ? 'mode' : key === 'obfs-host' ? 'host' : key, val ?? true];
  }));
  return { ...at, type: 'ss', cipher: pair.slice(0, sep), password: pair.slice(sep + 1), ...(pluginName ? { plugin: pluginName, 'plugin-opts': pluginOptions } : {}) };
}

/** `user:password` as text, or as one Base64 word, which is how v2rayN writes it for SOCKS. */
function signIn({ user, pass }: Link): Proxy {
  if (pass || !user) return { username: user, password: pass };
  const pair = from64(user), sep = pair.indexOf(':');
  return sep >= 0 && /^[\x20-\x7e]*$/.test(pair) ? { username: pair.slice(0, sep), password: pair.slice(sep + 1) } : { username: user, password: '' };
}

/** The key is the user, the rest is in the query. Its address is the one inside the tunnel. */
function wireguard({ user, query, at }: Link): Proxy | undefined {
  const inside = (query.any('address', 'ip') ?? '').split(',').map(item => item.trim().replace(/\/\d+$/, '')).filter(Boolean);
  const key = query.any('publickey', 'public-key'), reserved = query.get('reserved')?.split(',').map(Number);
  if (!user || !key || !inside.length) return undefined;
  const [ip, ipv6] = [inside.find(item => !item.includes(':')), inside.find(item => item.includes(':'))];
  return { ...at, type: 'wireguard', 'private-key': user, 'public-key': key, ...(ip ? { ip } : {}), ...(ipv6 ? { ipv6 } : {}), udp: true,
    ...(query.get('presharedkey') ? { 'pre-shared-key': query.get('presharedkey') } : {}),
    ...(reserved?.length === 3 && reserved.every(Number.isInteger) ? { reserved } : {}), ...(Number(query.get('mtu')) ? { mtu: Number(query.get('mtu')) } : {}) };
}

/** The certificate itself, by its SHA-256: a check that is stricter than the usual one. */
const pinned = (text: string | undefined): Proxy => { const hex = text?.replace(/[:\s-]/g, '') ?? ''; return /^[0-9a-f]{64}$/i.test(hex) ? { fingerprint: hex } : {}; };
const hysteria = ({ user, pass, query, at }: Link): Proxy => ({ ...at, type: 'hysteria2', password: pass ? `${user}:${pass}` : user, sni: query.any('sni', 'peer'), alpn: listed(query.get('alpn')),
  obfs: query.get('obfs') || undefined, 'obfs-password': query.get('obfs-password') || undefined, ports: query.get('mport') || undefined, ...pinned(query.any('pinSHA256', 'pinsha256')), ...unchecked(query) });
/** A proxy says so by its port, its user or a name behind it. Without them, or with a path, a web address is a page or a file, and lists and pages are full of those. */
function web({ text, url, user, pass, scheme, at }: Link): Proxy | undefined {
  const [head, name] = text.split(/#(.*)/s, 2);
  if (url.pathname.length > 1 || url.search || !(user || /:\d+\/?$/.test(head) || name && !head.endsWith('/'))) return undefined;
  return { ...at, type: 'http', username: user, password: pass, tls: scheme === 'https' };
}
const socks = (link: Link): Proxy => ({ ...link.at, type: 'socks5', ...signIn(link), tls: false });

/**
 * VLESS with an encryption of its own. What is no such thing (`encryption=auto`, as some programs write) is left out, as
 * the server has none either; a kind that the core does not know stays among what is named.
 */
const ENCRYPTION = /^mlkem768x25519plus\.(?:native|xorpub|random)\.(?:0rtt|1rtt)(?:\.[\w-]+)+$/;
const vless = ({ user, query, at }: Link, ignored: string[]): Proxy => {
  const encryption = query.get('encryption') ?? '';
  if (encryption.includes('.') && !ENCRYPTION.test(encryption)) ignored.push('encryption');
  return { ...at, type: 'vless', uuid: user, flow: query.get('flow') || undefined, ...(ENCRYPTION.test(encryption) ? { encryption } : {}), 'packet-encoding': query.get('packetEncoding') || undefined, ...tlsOf(query), ...over(query, ignored) };
};
const over = (query: Asked, ignored: string[]) => {
  const type = query.get('type') || 'tcp', way = transport(type, query.get('path'), query.get('host'), query, ignored);
  return way.network === 'grpc' && query.get('mode') === 'multi' ? (ignored.push('mode'), way) : way;
};

const READERS: Record<string, (link: Link, ignored: string[]) => Proxy | undefined> = {
  http: web, https: web, socks, socks5: socks, ss: shadowsocks, hysteria2: hysteria, hy2: hysteria, wireguard, wg: wireguard, vless,
  trojan: ({ user, query, at }, ignored) => ({ ...at, type: 'trojan', password: user, ...tlsOf(query, true), ...over(query, ignored) }),
  tuic: ({ user, pass, query, at }) => ({ ...at, type: 'tuic', uuid: user, password: pass, sni: query.any('sni', 'peer'), 'congestion-controller': query.any('congestion_control', 'congestion-controller'),
    'udp-relay-mode': query.any('udp_relay_mode', 'udp-relay-mode'), alpn: listed(query.get('alpn')), ...(query.on('disable_sni') ? { 'disable-sni': true } : {}), ...unchecked(query) }),
  anytls: ({ user, query, at }) => ({ ...at, type: 'anytls', password: user, sni: query.any('sni', 'peer'), 'client-fingerprint': query.get('fp') || undefined, alpn: listed(query.get('alpn')), ...unchecked(query) })
};
/** It is always TLS with these, so a link that says so says nothing new. */
const TLS = new Set(['hysteria2', 'hy2', 'tuic', 'anytls']);

/** SIP002 has the user as Base64 and the server in the open. Older links have all of it in one Base64 word. */
function openAddress(line: string): string | undefined {
  if (!line.startsWith('ss://') || line.split(/[?#]/, 1)[0].includes('@')) return line;
  const [encoded, suffix = ''] = line.slice(5).split(/(?=[?#])/s, 2), address = from64(encoded), at = address.lastIndexOf('@');
  return at < 0 ? undefined : `ss://${Buffer.from(address.slice(0, at)).toString('base64url')}@${address.slice(at + 1)}${suffix}`;
}

/** `ignored`: by name what the link asks for and the node will not have. */
export function shareLink(line: string): { proxy: Proxy; ignored: string[] } | undefined {
  try {
    if (line.startsWith('vmess://')) return vmess(line);
    const text = openAddress(line);
    if (!text) return undefined;
    const url = new URL(text), scheme = url.protocol.slice(0, -1);
    const name = decodeURIComponent(url.hash.slice(1)) || `${scheme} ${createHash('sha256').update(text).digest('hex').slice(0, 6)}`;
    const query = new Asked(new Map(url.searchParams)), ignored: string[] = [];
    if (TLS.has(scheme)) { query.get('type'); if (query.get('security') === 'reality') ignored.push('security'); }
    const proxy = READERS[scheme]?.({ text, url, scheme, user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password), query, at: { name, server: url.hostname, port: url.port || (DEFAULT_PORT[scheme] ?? '') } }, ignored);
    return proxy && { proxy, ignored: [...query.left(), ...ignored] };
  } catch { return undefined; }
}
