import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { regionInText } from '../persona/PersonaCatalog.js';
import { shareLink } from './shareLinks.js';

/** `feed` names the subscription a node came from (feedKey of its URL), for feed-scoped resolver mappings. */
export interface PoolNode {
  name: string; id: string; region?: string; feed?: string; proxy: Record<string, unknown>;
  /** The provider's name, where Waymark had to add something to it. */
  base?: string;
  /** Its list asks that nobody checks the certificate of the server. It is checked all the same, so this node may never answer (#391). */
  asksUnchecked?: true;
  /** From a list that anybody can read (network.publicLists): only for profiles that keep no sign-ins, and known by the connection it makes, as tomorrow's list gives its name to another server. */
  shared?: true;
}
const protocols = new Set(['http', 'socks5', 'ss', 'vmess', 'vless', 'trojan', 'hysteria2', 'tuic', 'anytls', 'wireguard']);
const options = new Set(('type server port username password cipher uuid alterId network tls sni servername alpn udp flow obfs obfs-password plugin plugin-opts ws-opts grpc-opts http-opts h2-opts xhttp-opts reality-opts client-fingerprint ' +
  'encryption packet-encoding fingerprint skip-cert-verify disable-sni congestion-controller udp-relay-mode reduce-rtt auth up down ports hop-interval private-key public-key pre-shared-key reserved ip ipv6 mtu').split(' '));
const from64 = (value: string) => Buffer.from(value, 'base64url').toString('utf8');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Territories that fly their state's own flag, so that both flags look the same in every font (CLDR gives the emoji one
 * picture). A provider that picks one of them means the state: nobody lives on most of these islands, and none has exits.
 */
const SAME_FLAG: Readonly<Record<string, string>> = { UM: 'US', HM: 'AU', BV: 'NO', SJ: 'NO', MF: 'FR' };

/** The region a feed gives a node, by a field, a flag or the country in its name: a label, which counts until the exit itself has been measured (nodeSurvey.ts). */
function nodeRegion(value: unknown, name: string): string | undefined {
  const flag = name.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u)?.[0];
  const label = typeof value === 'string' && /^[a-z0-9-]{2,12}$/i.test(value) ? value.toUpperCase()
    : flag ? [...flag].map(c => String.fromCharCode(c.codePointAt(0)! - 0x1f1e6 + 65)).join('') : regionInText(name);
  return label && (SAME_FLAG[label] ?? label);
}

/** The name alone, hashed. Up to 0.30 it was the node's id. */
export const nameKey = (name: string) => `node-${createHash('sha256').update(name).digest('hex').slice(0, 24)}`;
const nodeId = (feed: string | undefined, name: string) => nameKey(`${feed ?? 'own'}\0${name}`);
/** A longer name is none that a person could tell from another. */
const NAME_LENGTH = 160;
/** What a choice of node can say besides a name; a node called like that would be out of reach, or worse, mean something else. */
const RESERVED = /^(?:auto|public|direct|system|region:.*)$/i;

/** Every text among the options of a node, their names included. No option of the core goes deeper than five levels, and one that does would be too deep for the config. */
function textsIn(value: unknown, level = 0): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  if (level > 5) throw new Error('deeper than any option');
  return Object.entries(value).flatMap(([key, item]) => [key, ...textsIn(item, level + 1)]);
}
const optionOf = (value: unknown, key: string) => record(value) ? value[key] : undefined;

/**
 * Whether the core can be given these options. Half a character (a lone surrogate) is no text to it, and it would refuse
 * all nodes for that one. And what it writes into the head of a request has no line breaks: it checks paths, hosts and
 * headers itself, but the method goes out as it stands, so a list could write requests of its own to any address.
 */
function sound(proxy: Record<string, unknown>): boolean {
  const heads = Object.entries(proxy).filter(([key]) => key.endsWith('-opts')).map(([, value]) => value);
  const methods = [optionOf(proxy['http-opts'], 'method'), optionOf(proxy['xhttp-opts'], 'uplink-http-method')];
  return !textsIn(proxy).some(text => /\p{Surrogate}/u.test(text)) && !textsIn(heads).some(text => /[\x00-\x1f\x7f]/.test(text))
    && methods.every(method => !method || typeof method === 'string' && /^[\w!#$%&'*+.^`|~-]+$/.test(method));
}

/**
 * One Clash proxy entry as a node, keeping only the proxy options Waymark passes to the core. One it cannot read is undefined, never an error: the nodes beside it are good.
 *
 * `own`: the person added this very node, and agreed where its certificate is not to be checked. For a node of a feed
 * nobody did: whoever writes the feed, or stands on the way to the node, would read what goes through it.
 */
export function nodeOf(value: unknown, regions: Record<string, string>, own = false): PoolNode | undefined {
  if (!record(value)) return undefined;
  const { type, server } = value;
  const name = typeof value.name === 'string' && RESERVED.test(value.name.trim()) ? `${value.name.trim()} (node)` : value.name;
  const port = Number(value.port);
  if (typeof name !== 'string' || !name.trim() || name.length > NAME_LENGTH || /[\x00-\x1f\x7f]/.test(name) || typeof type !== 'string' || !protocols.has(type) ||
      typeof server !== 'string' || !/^[\w.:[\]-]+$/.test(server) || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const id = nameKey(name);
  const region = nodeRegion(Object.hasOwn(regions, name) ? regions[name] : value.region ?? value.country, name);
  const proxy = Object.fromEntries(Object.entries(value).filter(([key]) => options.has(key)));
  try { if (!sound(proxy)) return undefined; } catch { return undefined; }
  // Lists have words there that are neither: `encryption: auto`, or a browser where the SHA-256 of a certificate belongs. The core would refuse the node for them, and it works without.
  if (!/\./.test(String(proxy.encryption ?? ''))) delete proxy.encryption;
  if (!/^(?:[0-9a-f]{2}:?){32}$/i.test(String(proxy.fingerprint ?? ''))) delete proxy.fingerprint;
  // The certificate is known by its SHA-256, which is stricter than the usual check.
  if (proxy.fingerprint) delete proxy['skip-cert-verify'];
  const asksUnchecked = !own && proxy['skip-cert-verify'] === true;
  if (!own || proxy['skip-cert-verify'] !== true) delete proxy['skip-cert-verify'];
  return { id, name, region, ...(asksUnchecked ? { asksUnchecked } : {}), proxy: { ...proxy, name: id, type, server: server.replace(/^\[|\]$/g, ''), port } };
}

/**
 * The resolver dependencies a Clash feed declares for hosts (issue #51): domain patterns of its `dns.nameserver-policy`
 * and `hosts`, and whether `dns.proxy-server-nameserver` resolves every node host. They are only detected, to explain
 * why a node host may not resolve; Waymark never imports a feed's DNS, hosts, rules or controller settings. `hints` keeps
 * which resolvers the feed names, unchecked and never used, to say what to approve when its nodes fail (#81).
 */
export interface FeedResolverNeeds { patterns: string[]; proxyServer: boolean; hints?: FeedResolverHints }
export interface FeedResolverHints { policy: Array<{ patterns: string[]; servers: string[] }>; proxyServers: string[]; bootstrap: string[] }
export interface ParsedFeed { nodes: PoolNode[]; needs: FeedResolverNeeds }

const patternsOf = (key: string) => key.split(',').map(item => item.trim().toLowerCase()).filter(item => item && !item.includes(':'));
const textList = (value: unknown) => (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === 'string' && item.length <= 300).slice(0, 16);

function resolverNeeds(data: Record<string, unknown>): FeedResolverNeeds {
  const dns = record(data.dns) ? data.dns : {};
  const keys = [record(dns['nameserver-policy']) ? Object.keys(dns['nameserver-policy']) : [], record(data.hosts) ? Object.keys(data.hosts) : []].flat();
  const patterns = keys.flatMap(patternsOf).slice(0, 1024);
  const proxyServer = Array.isArray(dns['proxy-server-nameserver']) ? dns['proxy-server-nameserver'].length > 0 : typeof dns['proxy-server-nameserver'] === 'string';
  const policy = record(dns['nameserver-policy']) ? Object.entries(dns['nameserver-policy']).slice(0, 1024).map(([key, value]) => ({ patterns: patternsOf(key), servers: textList(value) })) : [];
  const hints = { policy: policy.filter(item => item.patterns.length), proxyServers: textList(dns['proxy-server-nameserver']), bootstrap: textList(dns['default-nameserver']) };
  return { patterns, proxyServer, hints };
}

/**
 * A list for everybody has its own address behind every name, and numbers them: "US美国(site.example) (34)". What most names
 * have in brackets, and the number, say nothing about a node that is known by its connection anyway.
 */
function withoutAds(items: unknown[]): unknown[] {
  const named = items.filter(item => record(item) && typeof item.name === 'string' && item.name.length <= NAME_LENGTH) as Array<Record<string, unknown> & { name: string }>, seen = new Map<string, number>();
  for (const { name } of named) for (const part of new Set(name.match(/[(（[【][^()（）[\]【】]*[)）\]】]/g))) seen.set(part, (seen.get(part) ?? 0) + 1);
  const ads = [...seen].filter(([, count]) => count > 3 && count > named.length / 2).map(([part]) => part);
  return named.map(item => ({ ...item, name: ads.reduce((name, ad) => name.replace(ad, ' '), item.name.replace(/\s*\(\d+\)\s*$/, '')).replace(/\s+/g, ' ').trim() || item.name }));
}

/**
 * `anyones`: a list for everybody, whose names are not worth keeping whole.
 *
 * The text can be anybody's, and up to 2 MB long. A pattern that may cross the end of a line starts again at each of a
 * million empty ones, so none here does.
 */
export function parseFeed(text: string, regions: Record<string, string> = {}, anyones = false): ParsedFeed {
  const { items, needs } = entriesOf(text);
  const values = items.map(({ value }) => value);
  return { nodes: (anyones ? withoutAds(values) : values).flatMap(item => { const node = nodeOf(item, regions); return node ? [node] : []; }), needs };
}

/** What the core knows and Waymark leaves out of a Clash entry without a loss: about this program, or the same without it. */
const LEFT_OUT = new Set(['name', 'region', 'country', 'tfo', 'mptcp', 'ip-version', 'udp-over-tcp', 'udp-over-tcp-version', 'xudp', 'packet-addr']);
/** Nodes that a person pasted, each with the names of what it asks for and will not have: one that lacks what it needs never answers, and nobody could say why (#391). */
export const pastedNodes = (text: string, regions: Record<string, string> = {}): Array<{ node: PoolNode; ignored: string[] }> => entriesOf(text).items.flatMap(({ value, ignored }) => {
  const node = nodeOf(value, regions, true);
  return node ? [{ node, ignored: ignored ?? Object.entries(value as object).filter(([key, said]) => said && !options.has(key) && !LEFT_OUT.has(key)).map(([key]) => key) }] : [];
});

function entriesOf(text: string): { items: Array<{ value: unknown; ignored?: string[] }>; needs: FeedResolverNeeds } {
  const input = text.trim();
  const decoded = /^[a-z0-9+/_=\s-]+$/i.test(input) ? from64(input.replace(/\s/g, '')) : '';
  let items: unknown[] = [];
  let needs: FeedResolverNeeds = { patterns: [], proxyServer: false };
  if (/(?:^|\n)[^\S\n]*[\w-]+:[^\S\n]*\/\//.test(decoded || input)) return { items: (decoded || input).split(/\r?\n/).map(line => { const link = shareLink(line.trim()); return { value: link?.proxy, ignored: link?.ignored }; }), needs };
  else {
    try {
      const data = parse(input, { maxAliasCount: 0, prettyErrors: false, logLevel: 'silent', uniqueKeys: false }) as unknown;
      if (record(data) && Array.isArray(data.proxies)) { items = data.proxies; needs = resolverNeeds(data); }
      else if (Array.isArray(data)) items = data;
    } catch { /* report only the subscription number to the caller */ }
  }
  return { items: items.map(value => ({ value })), needs };
}

/** What makes a node the connection it is, whatever a list calls it and whichever form the list has. */
export function connectionOf({ proxy }: Pick<PoolNode, 'proxy'>): string {
  // A fact can be a list, as the paths of http-opts are, or nonsense that has no text of its own.
  const plain = (fact: unknown) => fact && typeof fact === 'object' ? JSON.stringify(fact) : String(fact ?? '');
  const network = plain(proxy.network ?? 'tcp'), opts = proxy[`${network}-opts`], headers = optionOf(opts, 'headers');
  const facts = [proxy.type, String(proxy.server).toLowerCase(), proxy.port, proxy.uuid ?? proxy.password ?? proxy['private-key'], proxy.username, network, optionOf(opts, 'path') ?? optionOf(opts, 'grpc-service-name'),
    optionOf(headers, 'Host') ?? optionOf(headers, 'host') ?? optionOf(opts, 'host'), proxy.servername ?? proxy.sni, optionOf(proxy['reality-opts'], 'public-key')];
  return createHash('sha256').update(JSON.stringify(facts.map(plain))).digest('hex').slice(0, 24);
}

/**
 * Gives each node its id and a name of its own. The id comes from where the node is from and its name there, so nothing
 * another provider adds or removes can put a different server behind it. A second "Hong Kong 01" with another server
 * gets a number behind its name; the same server twice is one node.
 *
 * A node of a list for everybody has its id from the connection, and a piece of it behind the name: tomorrow's list has
 * the same name for another server, and the same server under another name.
 */
export function distinctNodes(nodes: PoolNode[]): PoolNode[] {
  const names = new Map<string, string>(), ids = new Set<string>(), result: PoolNode[] = [];
  const address = ({ proxy }: PoolNode) => `${proxy.type} ${proxy.server} ${proxy.port}`;
  const keep = (node: PoolNode, base: string, name: string, id: string) => {
    ids.add(id);
    names.set(name, address(node));
    const { base: _base, ...rest } = node;
    result.push({ ...rest, name, id, ...(name !== base ? { base } : {}), proxy: { ...node.proxy, name: id } });
  };
  for (const node of nodes) {
    const base = node.base ?? node.name;
    if (node.shared) {
      const connection = connectionOf(node), id = nameKey(`connection\0${connection}`);
      let shown = 4;
      while (names.has(`${base} #${connection.slice(0, shown)}`)) shown += 2;
      if (!ids.has(id)) keep(node, base, `${base} #${connection.slice(0, shown)}`, id);
      continue;
    }
    let name = base;
    for (let n = 2; names.has(name) && names.get(name) !== address(node); n++) name = `${base} (${n})`;
    if (names.has(name)) continue;
    let id = nodeId(node.feed, base);
    for (let n = 2; ids.has(id); n++) id = nodeId(node.feed, `${base}\0${n}`);
    keep(node, base, name, id);
  }
  return result;
}

/** `region:US`, a profile's choice of any node there, as `US`. */
export const regionOfSelector = (selector: string): string | undefined => {
  const region = /^region:([a-z0-9-]{2,12})$/i.exec(selector)?.[1].toUpperCase();
  return region && (SAME_FLAG[region] ?? region);
};

export function parseSubscription(text: string, regions: Record<string, string> = {}): PoolNode[] {
  return parseFeed(text, regions).nodes;
}

/** The nodes that a person added themselves, as the settings keep them. */
export const ownNodes = (text: string, regions: Record<string, string> = {}): PoolNode[] => pastedNodes(text, regions).map(({ node }) => node);
