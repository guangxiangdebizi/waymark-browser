import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { AppConfig } from '../../types.js';
import { egressIdentityFor } from './EgressHealthLedger.js';
import { isTimeZone, type ExitMark } from '../persona/PersonaCatalog.js';
import { DOMESTIC_ECHO_URL, GEO_ECHO_URLS, type EgressGeo, type EgressSide, type Places } from './egressGeo.js';
import { expandIpv6, networkOf } from './ipNetwork.js';

/** What outlives a restart: the salt, which addresses each path was last seen to leave from and in which country, which node a pool route was on, and the place of a network, under its salted hash. */
export interface ExitMemory {
  salt: string; seen: Record<string, { ips: string[]; at: number; country?: string }>; nodes: Record<string, string>;
  places?: Record<string, Omit<EgressSide, 'ip'> & { at: number }>;
}

/** What the pool notes and asks about its own nodes. */
export interface NodeExits {
  /** `exit` names the address and gives nothing away: the same for every node that leaves there. */
  of(node: string): { exit: string; country?: string; at: number } | undefined;
  note(seen: ReadonlyArray<{ node: string; ip: string; country?: string }>): void;
}
const DAY_MS = 86_400_000;
/** What nobody has seen for that long says nothing about today, and lists that change every day would fill the book. */
const FORGET_MS = 30 * DAY_MS;
/** A network seldom moves, and a week has it asked about once where every start asked before. `network.placeDays` sets another time. */
const PLACE_DAYS = 7;

/**
 * Which paths out of this computer are one exit to a site (#135, #137). A path is named by the configuration (a proxy
 * address with a seal of its login, a pool node, direct, system); two local proxy ports are two paths, and yet a site sees
 * one address if both leave from it. Whenever a profile's address is measured anyway, at a launch or in the profiles
 * listing, it is noted here, as a salted hash. Paths that share an address are one exit. A path nobody has measured is
 * an exit of its own.
 */
export class ExitBook {
  private readonly observed = new Map<string, { ip: string; at: number }>();
  observedNode(id: string) {
    const live = this.observed.get('pool:' + id);
    return live && Date.now() - live.at < DAY_MS ? live : undefined;
  }
  private memory: ExitMemory = { salt: randomBytes(16).toString('hex'), seen: {}, nodes: {} };
  private keep?: (memory: ExitMemory) => void;
  /** Paths that profiles are being given right now, so that two changes at once see each other. */
  readonly claims = new Map<string, string>();
  /** Told whenever a service that names places refuses this computer or an exit. */
  onRefused: (service: string) => void = () => undefined;

  constructor(private readonly config: Pick<AppConfig, 'profiles' | 'proxy' | 'network'>, private readonly poolNode: (profile: string) => string | undefined = () => undefined) {}

  /** Takes up what an earlier run knew, and is told whenever something changes. What this run has already seen is newer. */
  bind(known: ExitMemory | undefined, keep: (memory: ExitMemory) => void) {
    if (known) {
      const fresh = this.memory;
      this.memory = { salt: known.salt, seen: { ...known.seen }, nodes: { ...known.nodes, ...fresh.nodes }, places: { ...known.places } };
      // Hashed with another salt, so it says nothing any more; the next measurement brings it back.
      if (Object.keys(fresh.seen).length) for (const key of Object.keys(fresh.seen)) delete this.memory.seen[key];
    }
    this.keep = keep;
    keep(this.memory);
  }

  /** The path a profile takes to an address. A pool that has not started yet answers with the node the profile was on last. */
  keyOf(profile: string, url: string): string {
    const node = this.poolNode(profile), identity = egressIdentityFor(this.config, profile, url, node, this.seal);
    if (!identity) return 'loopback';
    if (identity.server.kind !== 'pool') return identity.key;
    if (identity.server.selector === 'none') return 'direct';
    const route = `${profile} ${identity.server.selector}`;
    if (!node) return this.memory.nodes[route] ?? identity.key;
    if (this.memory.nodes[route] !== identity.key) { this.memory.nodes[route] = identity.key; this.keep?.(this.memory); }
    return identity.key;
  }

  /** Where a profile's traffic was just seen to leave. */
  note(profile: string, geo: Pick<EgressGeo, 'domestic' | 'international'> | undefined, now = Date.now()) {
    this.noteBy(url => this.keyOf(profile, url), geo, now);
  }

  /** Where a path was just seen to leave, whoever takes it. */
  notePath(key: string, geo: Pick<EgressGeo, 'domestic' | 'international'> | undefined, now = Date.now()) { this.noteBy(() => key, geo, now); }

  private noteBy(keyFor: (url: string) => string, geo: Pick<EgressGeo, 'domestic' | 'international'> | undefined, now: number) {
    const found = new Map<string, { ips: Set<string>; country?: string }>();
    for (const [url, side] of [[DOMESTIC_ECHO_URL, geo?.domestic], [GEO_ECHO_URLS[0], geo?.international]] as const) {
      if (!side?.ip) continue;
      const key = keyFor(url), { ips, country } = found.get(key) ?? { ips: new Set<string>() };
      if (key.startsWith('pool:')) this.observed.set(key, { ip: side.ip, at: now });
      found.set(key, { ips: ips.add(this.hash(side.ip)), country: side.country ?? country });
    }
    for (const [key, { ips, country }] of found) this.see(key, [...ips].sort(), country, now);
    if (found.size) this.keep?.(this.memory);
  }

  /** An answer that names no country does not take away what was known of the same address. */
  private see(key: string, ips: string[], country: string | undefined, at: number): void {
    const before = this.memory.seen[key], known = country ?? (before?.ips.some(ip => ips.includes(ip)) ? before.country : undefined);
    this.memory.seen[key] = { ips, at, ...(known ? { country: known } : {}) };
  }

  /** The nodes of the pool, all at once: the memory is written as a whole. */
  noteNodes(seen: ReadonlyArray<{ node: string; ip: string; country?: string }>, now = Date.now()): void {
    if (!seen.length) return;
    for (const { node, ip, country } of seen) {
      this.observed.set('pool:' + node, { ip, at: now });
      this.see(`pool:${node}`, [this.hash(ip)], country, now);
    }
    for (const [key, item] of this.observed) if (now - item.at >= DAY_MS) this.observed.delete(key);
    for (const [key, { at }] of Object.entries(this.memory.seen)) if (key.startsWith('pool:') && now - at > FORGET_MS) delete this.memory.seen[key];
    this.keep?.(this.memory);
  }

  node(id: string): ReturnType<NodeExits['of']> {
    const seen = this.memory.seen[`pool:${id}`];
    return seen && { exit: seen.ips[0], at: seen.at, ...(seen.country ? { country: seen.country } : {}) };
  }

  /**
   * The place of an address, once somebody has named it (#334): who starts behind it next has not to ask again. It is kept
   * for the network (IPv4 /24, IPv6 /48), as that is what the services know, and as many a public proxy takes another
   * address of its network for each connection: 64 of 111 on one list. After `placeDays` it is asked about again, and if
   * nobody answers then, what was said before still holds.
   */
  readonly places: Places = {
    of: ip => {
      const { at, ...place } = this.memory.places?.[this.seal(networkOf(ip))] ?? { at: -Infinity };
      return this.age(at) < this.placeMs ? place : this.lasts(at) ? { ...place, old: true } : undefined;
    },
    note: ({ ip, ...place }) => {
      if (!place.country || !isTimeZone(place.timezone)) return;
      const kept = Object.entries(this.memory.places ?? {}).filter(([, { at }]) => this.lasts(at));
      this.memory.places = { ...Object.fromEntries(kept), [this.seal(networkOf(ip))]: { ...place, at: Date.now() } };
      this.keep?.(this.memory);
    },
    refused: service => this.onRefused(service)
  };
  private get placeMs(): number { return (this.config.network?.placeDays ?? PLACE_DAYS) * DAY_MS; }
  private age(at: number): number { return Date.now() - at; }
  private lasts(at: number): boolean { return this.age(at) < Math.max(this.placeMs, FORGET_MS); }

  /** What a file may hold of an address, to tell another one from it later (#342). One marked with another salt, by another Waymark, compares with nothing. */
  markOf(ip: string): ExitMark { return { [isIP(ip) === 6 ? 'v6' : 'v4']: `${this.seal('salt').slice(0, 8)}-${this.hash(ip)}` }; }

  /** Every path that leaves from an address this one was seen at, itself included. */
  group(key: string): string[] {
    const members = new Set([key]), ips = new Set(this.memory.seen[key]?.ips);
    for (let before = -1; before !== members.size;) {
      before = members.size;
      for (const [other, seen] of Object.entries(this.memory.seen)) {
        if (members.has(other) || !seen.ips.some(ip => ips.has(ip))) continue;
        members.add(other);
        for (const ip of seen.ips) ips.add(ip);
      }
    }
    return [...members].sort();
  }

  /**
   * Whether two paths leave from the same address wherever they go. Proxies that send domestic sites straight have that
   * one address in common and differ in the other, so they are one group for the limits, and still two exits.
   */
  same(a: string, b: string): boolean {
    const [one, two] = [this.memory.seen[a]?.ips, this.memory.seen[b]?.ips];
    return a === b || Boolean(one && two && one.length === two.length && one.every(ip => two.includes(ip)));
  }

  /** The country a path was last seen to leave from, if anybody has named one. */
  countryOf(key: string): string | undefined { return this.memory.seen[key]?.country; }

  /** Whether the exit is known by its address, not only by the name of the path. */
  measured(key: string): boolean { return Boolean(this.memory.seen[key]); }

  /** A name for the exit that gives nothing away: no address, no proxy. */
  idOf(key: string): string { return this.hash(this.group(key)[0]).slice(0, 12); }

  /** An IPv6 line gives a computer many addresses with one /64 in common, so that part names the exit. */
  private hash(value: string): string { return this.seal(isIP(value) === 6 ? expandIpv6(value).slice(0, 4).join(':') : value); }
  /** The same word for the same thing as long as the salt is kept, and nobody can tell from it what that was. */
  readonly seal = (part: string): string => createHash('sha256').update(`${this.memory.salt} ${part}`).digest('hex').slice(0, 32);
}

const books = new WeakMap<object, ExitBook>();
/** The book of one instance, known by its configuration, as a launch has nothing else of the instance in hand. */
export const exitsOf = (config: object): ExitBook | undefined => books.get(config);
/** The pool is made before the book is, and a pool in a test has none: until then it knows nothing and keeps nothing. */
export const nodeExits = (config: object): NodeExits => ({ of: node => exitsOf(config)?.node(node), note: seen => exitsOf(config)?.noteNodes(seen) });
export function openExits(config: Pick<AppConfig, 'profiles' | 'proxy' | 'network'>, poolNode?: (profile: string) => string | undefined): ExitBook {
  const book = new ExitBook(config, poolNode);
  books.set(config, book);
  return book;
}
