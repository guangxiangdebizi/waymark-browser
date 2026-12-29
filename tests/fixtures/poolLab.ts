import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ExitBook, type ExitMemory } from '../../src/browser/network/exits.js';
import type { LaunchCore } from '../../src/browser/network/mihomo.js';
import type { NodeCache } from '../../src/browser/network/nodeStore.js';
import { NetworkPool } from '../../src/browser/network/Pool.js';
import { networkSettings } from '../../src/core/networkSettings.js';

/** What a site answers under an address: a text, one with the mark a conditional request goes by, or where it has moved to. */
export type Served = string | { body: string; etag?: string } | { moved: string } | { error: number };
export interface PoolLab {
  /** Served by address; may change while the pool runs. */
  web: Record<string, Served | undefined>;
  /** How long each node takes to answer, by name; undefined: it does not. */
  delays?: (name: string, variant?: Record<string, unknown>) => number | undefined;
  adapters?: () => Promise<import('../../src/core/platform/HostPlatform.js').Adapters>;
  /** What the check itself takes, in ms. */
  takes?: (name: string) => number;
  /** Where a node leaves, by name. */
  leaves?: (name: string) => { ip: string; country?: string } | undefined;
  /** Whether the core will have a node; `silently`: it does not say which one it is. */
  refuses?: (proxy: Record<string, unknown>) => boolean | 'silently';
  /** Whether it refuses a whole config, whose nodes are all good. */
  refusesAll?: (config: Config) => boolean;
  /** What else a start of the core means, told as the real one is; where it fails, there is no core. */
  started?: (options: Parameters<LaunchCore>[0]) => Promise<void> | void;
  /** The core is up but refuses a selector write for this listener. */
  refusesPoint?: (profile: string) => boolean;
  dir?: string;
  memory?: ExitMemory;
  /** How long the site takes to answer, in ms. */
  slow?: number | ((url: string) => number);
  /** Whether the core answers at all when it is given a config of so many proxies. */
  mute?: (proxies: number) => boolean;
  /** Which profiles keep no sign-ins; left out, those whose name begins with `anon`. */
  anonymous?: (profile: string) => boolean;
  caches?: { cache?: NodeCache; lists?: NodeCache };
  /** Profiles that nobody uses when the pool is made. */
  idle?: string[];
  /** How often the pool does what, where a test cannot wait for it. */
  times?: { refreshMs?: number; retryMs?: number; healthMs?: number; maxRetryMs?: number };
}
export interface Config { proxies?: Array<Record<string, unknown>>; listeners?: Array<{ name: string; port: number }>; dns?: Record<string, unknown> }

/** A pool with a core that runs no process: it keeps what it is told and answers from tables. */
export async function poolLab(settings: unknown, routes: Array<[string, string]>, lab: PoolLab) {
  const dir = lab.dir ?? await mkdtemp(join(tmpdir(), 'wm-poollab-')), picks = new Map<string, string>(), checked: string[] = [], asked: Array<{ url: string; tag?: string; status: number }> = [];
  const log: Array<{ action: string; detail: Record<string, unknown> }> = [], ports = new Map<number, string>(), book = new ExitBook({ profiles: {} });
  /** How many proxies each config held that the core was given, taken or not, and the one it has. */
  const read: number[] = [], told: Array<{ profile: string; node: string }> = [];
  let memory: ExitMemory | undefined = lab.memory, loads = 0, starts = 0, has: Config = {}, crash = () => {}, pool!: NetworkPool;
  book.bind(lab.memory, next => { memory = structuredClone(next); });
  const nameOf = (id = '') => pool.nodes().find(node => node.id === id)?.name ?? '', known = new Map<string, string>();
  const launch: LaunchCore = async options => { let over = false; starts++; await lab.started?.(options); crash = () => { over = true; options.crashed(); }; return {
    stop: async () => undefined,
    request: async (path, data, method) => {
      if (over) throw new TypeError('fetch failed');
      if (path.startsWith('/configs')) {
        const config = JSON.parse((data as { payload: string }).payload) as Config, { proxies = [] } = config, bad = proxies.findIndex(proxy => !proxy.type || lab.refuses?.(proxy));
        read.push(proxies.length);
        if (lab.mute?.(proxies.length)) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        if (bad >= 0) return Response.json({ message: !proxies[bad].type ? `proxy ${bad}: missing type` : lab.refuses!(proxies[bad]) === 'silently' ? 'yaml: control characters are not allowed' : `proxy ${bad}: ss: unknown method: nope` }, { status: 400 });
        if (lab.refusesAll?.(config)) return Response.json({ message: 'dns: no such thing' }, { status: 400 });
        loads++; known.clear(); has = config; picks.clear(); ports.clear();
        for (const { name, port } of config.listeners ?? []) ports.set(port, name);
        return new Response(null, { status: 204 });
      }
      if (path.includes('/delay?')) {
        const proxy = path.split('/')[2], id = proxy.replace(/^r\d+-/, '');
        if (!known.has(id)) for (const row of pool.nodes()) known.set(row.id, row.name);
        const name = known.get(id);
        if (!name) return new Response(null, { status: 404 });
        known.set(id, name); checked.push(name);
        await sleep(lab.takes?.(name) ?? 0);
        const delay = lab.delays ? lab.delays(name, has.proxies?.find(p => p.name === proxy)) : 20;
        return delay === undefined ? new Response(null, { status: 504 }) : Response.json({ delay });
      }
      if (path === '/connections') return Response.json({ connections: [] });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      const { name } = data as { name: string };
      if (name !== 'REJECT' && path.startsWith('/proxies/wm-') && lab.refusesPoint?.(path.slice('/proxies/wm-'.length))) return new Response(null, { status: 503 });
      if (name !== 'REJECT' && !has.proxies?.some(proxy => proxy.name === name)) return new Response(null, { status: 404 });
      picks.set(path.slice('/proxies/'.length), name);
      if (path.startsWith('/proxies/wm-')) told.push({ profile: path.slice('/proxies/wm-'.length), node: name === 'REJECT' ? name : nameOf(name) });
      return new Response(null, { status: 204 });
    }
  }; };
  pool = new NetworkPool(dir, networkSettings(settings), new Map(routes), {
    launch, adapters: lab.adapters, log: event => log.push(event), anonymous: lab.anonymous ?? (profile => profile.startsWith('anon')), resolve: async () => [{ address: '203.0.113.1' }], idle: lab.idle, ...lab.caches, ...lab.times,
    exits: { of: node => book.node(node), note: seen => book.noteNodes(seen) },
    echo: port => async url => {
      const side = lab.leaves?.(nameOf(picks.get(ports.get(port) ?? '')));
      if (!side || !url.includes('cdn-cgi/trace')) throw new Error('no answer');
      return `ip=${side.ip}\nloc=${side.country ?? 'XX'}\n`;
    },
    fetch: async (input, init) => {
      const url = String(input), served = lab.web[url], tag = new Headers(init?.headers).get('if-none-match') ?? undefined;
      await sleep(typeof lab.slow === 'function' ? lab.slow(url) : lab.slow ?? 0);
      init?.signal?.throwIfAborted();
      if (served && typeof served === 'object' && 'moved' in served) { asked.push({ url, status: 301 }); if (init?.redirect === 'error') throw new TypeError('unexpected redirect'); return new Response(null, { status: 301, headers: { location: served.moved } }); }
      if (served && typeof served === 'object' && 'error' in served) { asked.push({ url, status: served.error }); return new Response('later', { status: served.error }); }
      const { body, etag } = typeof served === 'string' ? { body: served, etag: undefined } : served ?? { body: undefined, etag: undefined };
      const answer = body === undefined ? new Response('gone', { status: 404 }) : etag && tag === etag ? new Response(null, { status: 304 }) : new Response(body, { headers: etag ? { etag } : {} });
      asked.push({ url, ...(tag ? { tag } : {}), status: answer.status });
      return answer;
    }
  });
  const at = (profile: string) => { const id = picks.get(`wm-${profile}`)?.replace(/^r\d+-/, ''); return id === 'REJECT' ? 'REJECT' : nameOf(id); };
  const inside = pool as unknown as { scan?: Promise<void>; looking?: Promise<void>; lists?: Promise<void>; seating: Map<string, Promise<void>> };
  /** Until those that no round waits for have their nodes. */
  const seated = async () => { while (inside.seating.size) await Promise.allSettled([...inside.seating.values()]); };
  return {
    dir, pool, log, checked, asked, book, at, seated, read, told, loads: () => loads, starts: () => starts, config: () => has, crash: () => crash(), memory: () => memory,
    set: (next: unknown, refresh?: boolean) => pool.configure(networkSettings(next), refresh),
    /** Until what goes on behind the profiles is over: the reading of lists, the check of all nodes, and the look at where they leave. */
    settled: async () => { await inside.lists; await inside.scan; await inside.looking; await inside.looking; await pool.start(); await seated(); },
    done: async (keep = false) => { await pool.close(); if (!keep) await rm(dir, { recursive: true, force: true }); }
  };
}

/** Clash nodes, each as `name host [options]`. */
export const clash = (...nodes: string[]) => `proxies:\n${nodes.map(text => { const [name, host, ...more] = text.split('|').map(part => part.trim()); return `  - { name: "${name}", type: http, server: ${host}, port: 80${more.map(option => `, ${option}`).join('')} }`; }).join('\n')}\n`;
export const waitFor = async (holds: () => boolean, what: string, ms = 3000) => { for (const end = Date.now() + ms; !holds();) { if (Date.now() > end) throw new Error(`${what}: did not happen in ${ms} ms`); await sleep(10); } };
