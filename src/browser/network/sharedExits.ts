import { profileVisible } from '../../core/auth/access.js';
import { WaymarkError } from '../../errors.js';
import { profileSettings, type ProxyServer } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import type { ReadEcho } from './egress.js';
import { DOMESTIC_ECHO_URL, GEO_ECHO_URLS, probeEgressGeo } from './egressGeo.js';
import { proxyKey } from './EgressHealthLedger.js';
import type { ExitBook } from './exits.js';

type Config = Pick<AppConfig, 'profiles' | 'proxy' | 'network'>;
/** What a profile has in common with others: sites count them as one visitor, and so do the limits (#135). */
export interface SharedExit {
  /** The name the exit has in the pacing answers too; it holds no address. */
  id: string;
  /** The other profiles that leave there. */
  with: string[];
  /** Seen from one address, and not only given the same proxy. */
  measured: boolean;
  /** More profiles were given this exit than network.maxProfilesPerExit allows for a new one. They all go on working. */
  overLimit?: true;
}

const OVERSEAS = GEO_ECHO_URLS[0];
export const exitLimit = ({ network }: Config) => network?.maxProfilesPerExit ?? 1;
/** `auto`, `public` and a region say which nodes may be chosen, so until one is they name no exit. REJECT is what a profile has when there is none for it. */
const chosen = (key: string) => !/^pool:(?:auto|public|REJECT|region:.*)$/i.test(key);
const routed = (server: ProxyServer | undefined): server is ProxyServer & { kind: 'proxy' | 'pool' } => server?.kind === 'proxy' || server?.kind === 'pool' && server.selector !== 'none';

/**
 * The profiles that were given an exit, by the path they take. A profile without a route of its own, or set to direct or
 * the system proxy, uses this computer's connection as all do that were given none; it is no exit someone hands out.
 */
function given(config: Config, book: ExitBook, except?: string): Map<string, string> {
  const paths = new Map<string, string>();
  for (const [name, { proxy }] of profileSettings(config).profiles) if (routed(proxy)) paths.set(name, book.keyOf(name, OVERSEAS));
  for (const [name, key] of book.claims) paths.set(name, key);
  if (except !== undefined) paths.delete(except);
  return new Map([...paths].filter(([, key]) => chosen(key)));
}

/** Per profile, the exit it shares; profiles that share none are left out. Only names the caller may see are listed. */
export function sharedExits(config: Config, book: ExitBook): Map<string, SharedExit> {
  const members = new Map<string, Set<string>>(), exits = new Map<string, Map<string, string>>();
  for (const name of profileSettings(config).profiles.keys()) {
    const own = new Map([OVERSEAS, DOMESTIC_ECHO_URL].map(url => book.keyOf(name, url)).filter(chosen).map(key => [book.idOf(key), key]));
    exits.set(name, own);
    for (const id of own.keys()) members.set(id, (members.get(id) ?? new Set()).add(name));
  }
  const paths = given(config, book), found = new Map<string, SharedExit>();
  for (const [name, own] of exits) {
    const shared = [...own].find(([id]) => members.get(id)!.size > 1);
    if (!shared) continue;
    const [id, key] = shared, others = [...members.get(id)!].filter(other => other !== name && profileVisible(other));
    if (!others.length) continue;
    const mine = paths.get(name), rivals = mine === undefined ? 0 : [...paths].filter(([other, path]) => other !== name && book.same(path, mine)).length;
    found.set(name, { id, with: others, measured: book.measured(key), ...(rivals >= exitLimit(config) ? { overLimit: true as const } : {}) });
  }
  return found;
}

export interface NewExit {
  /** The nodes a pool selector may lead to, by id, as far as they are known. */
  nodes?(selector: string): string[];
  /** Reads an address echo over a proxy that no profile uses yet. */
  pathOver?(server: ProxyServer & { kind: 'proxy' }): Promise<{ read: ReadEcho; done?(): Promise<void> } | undefined>;
}

/**
 * Checks a route before a profile is given it (#137): the exit may have no more profiles than the limit. A proxy that
 * others might already leave through is asked for its address first. What the check cannot find out it lets pass; the
 * listing shows a shared exit once it is seen. Returns what gives the exit free again for the next check.
 */
export async function claimExit(config: Config, book: ExitBook, profile: string, server: ProxyServer | undefined, ports: NewExit = {}): Promise<() => void> {
  const release = () => { book.claims.delete(profile); };
  if (!routed(server)) return release;
  if (server.kind === 'pool') {
    // Until the pool has run, a profile fixed to a node is known by the name of the node, and later by its id.
    const named = [`pool:${server.selector}`].filter(chosen), nodes = (ports.nodes?.(server.selector) ?? []).map(id => `pool:${id}`);
    const choices = nodes.length ? nodes.map(key => [key, ...named]) : named.length ? [named] : [];
    const crowds = choices.map(keys => crowd(config, book, profile, ...keys));
    // The pool takes a node nobody has as long as there is one.
    if (crowds.length && crowds.every(({ full }) => full)) throw inUse(config, book, profile, choices[0][0], crowds[0].names, named.length ? `node "${server.selector}"` : `every node of "${server.selector}"`);
    if (named.length) book.claims.set(profile, choices[0][0]);
    return release;
  }
  const key = proxyKey(server, book.seal);
  const check = () => { const { full, names } = crowd(config, book, profile, key); if (full) throw inUse(config, book, profile, key, names, `the exit of ${proxyKey(server)}`); };
  check();
  book.claims.set(profile, key);
  try {
    if (config.network?.checkEgress !== false && given(config, book, profile).size) {
      const path = await ports.pathOver?.(server).catch(() => undefined);
      if (path) {
        try { book.notePath(key, await probeEgressGeo(path.read, 4500, book.places)); }
        finally { await path.done?.(); }
        check();
      }
    }
  } catch (error) { release(); throw error; }
  return release;
}

/** Checks the node that the pool chose for a new route, which it takes even if others have it when no other answers. */
export function assertExitFree(config: Config, book: ExitBook, profile: string): void {
  const key = book.keyOf(profile, OVERSEAS), { full, names } = chosen(key) ? crowd(config, book, profile, key) : { full: false, names: [] };
  if (full) throw inUse(config, book, profile, key, names, 'the only node that answers');
}

function crowd(config: Config, book: ExitBook, profile: string, ...keys: string[]) {
  const names = [...given(config, book, profile)].filter(([, path]) => keys.some(key => book.same(path, key))).map(([name]) => name);
  return { names, full: names.length >= exitLimit(config) };
}

function inUse(config: Config, book: ExitBook, profile: string, key: string, names: string[], what: string): WaymarkError {
  return exitInUse(profile, book.idOf(key), names, exitLimit(config), what);
}

export function exitInUse(profile: string, exit: string, names: string[], limit: number, what = 'the only node that answers'): WaymarkError {
  const seen = names.filter(profileVisible), hidden = names.length - seen.length;
  const who = [seen.length ? `profile${seen.length > 1 ? 's' : ''} ${seen.join(', ')}` : '', hidden ? `${hidden} profile${hidden > 1 ? 's' : ''} you cannot see` : ''].filter(Boolean).join(' and ');
  return new WaymarkError('EXIT_IN_USE',
    `Profile ${profile} was not changed: ${what} already serves ${who}, and network.maxProfilesPerExit allows ${limit} for each exit. ` +
    'A site sees one address there and Waymark keeps one limit for it, so another profile adds no visits. Choose another exit. ' +
    `To keep accounts, languages or test data apart behind this one, the person can set network.maxProfilesPerExit to ${names.length + 1} in the settings file and restart Waymark.`,
    { reason: 'exit-in-use', exit, profiles: seen, limit });
}
