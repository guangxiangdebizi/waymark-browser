import { isOwnLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { networkSettings, type NetworkOptions } from '../../core/networkSettings.js';
import { decide, invalid, policyOf, presets, ruleKey, type Policy } from '../../core/roadPolicy.js';
import { usage } from '../../errors.js';
import { keepsNoSignIns, profileSettings, routeFor } from '../../profiles.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import type { NetworkPool } from './Pool.js';
import { roadsFor } from './roads.js';
import type { Adapters } from '../../core/platform/HostPlatform.js';

export const rulesView = (settings: Policy) => ({ presets, rules: settings.rules ?? [], hops: settings.hops ?? {}, underlay: settings.underlay ?? 'system' });

interface Query {
  op?: 'get' | 'test' | 'set' | 'explain';
  rules?: unknown;
  hops?: unknown;
  underlay?: string | null;
  purpose?: 'browser' | 'download';
  url?: string;
  profile?: string;
}

export async function rulesAction(s: RuntimeState, pool: NetworkPool, q: Query, save: (policy: Policy) => Promise<void>) {
  const settings = s.config.network ?? networkSettings(undefined);
  if (!q.op || q.op === 'get') return rulesView(settings);
  const adapters = await pool.adapters();
  if (q.op === 'explain') return explain(s, pool, q, settings, adapters);
  // Without rules of its own a test is about the ones in use.
  const rules = q.rules ?? (q.op === 'test' ? settings.rules ?? [] : undefined);
  if (rules === undefined) throw usage('Pass rules, or [] to clear all rules.');
  const policy = policyOf({ rules, hops: q.hops ?? settings.hops, underlay: q.underlay ?? settings.underlay,
    profileUnderlays: settings.profileUnderlays } as Policy);
  const candidate = { ...settings, ...policy };
  for (const [name, hop] of Object.entries(policy.hops ?? {})) {
    if ('port' in hop && isOwnLoopbackPort(hop.port)) invalid('rule-hop', { hop: name, port: hop.port });
    if ('node' in hop && !pool.has(hop.node, false)) invalid('rule-hop', { hop: name });
  }
  if (q.op === 'test') return pool.testRoads(candidate);
  for (const [i, r] of (policy.rules ?? []).entries()) {
    for (const road of [r.underlay, ...r.fallback ?? []]) {
      if (road.startsWith('interface:') && !adapters.interfaces.includes(road.slice(10))) invalid('rule-road', { road, rule: i + 1 });
    }
  }
  if (q.underlay?.startsWith('interface:') && !adapters.interfaces.includes(q.underlay.slice(10))) invalid('rule-road', { road: q.underlay });
  await save(policy);
  return rulesView(candidate);
}

function explain(s: RuntimeState, pool: NetworkPool, q: Query, settings: NetworkOptions, adapters: Adapters) {
  let url: URL;
  try { url = new URL(q.url ?? ''); } catch { throw usage('Pass a URL to explain.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw usage('Expected HTTP or HTTPS.');
  const profile = q.profile;
  if (profile) {
    const route = routeFor(s.config, profile, url.href);
    if (profileSettings(s.config).profiles.get(profile)?.proxy?.kind !== 'pool') return { outside: 'no-pool' };
    if (q.purpose !== 'download' && route.server.kind !== 'pool') return { outside: 'direct-host' };
  }
  const choice = decide(settings, { profile, host: url.hostname, purpose: q.purpose, virtual: adapters.virtual,
    anonymous: !!profile && keepsNoSignIns(s.config, profile) });
  const { rule, name, underlay, limit, next } = choice;
  const road = roadsFor(settings, adapters).find(item => item.underlay === underlay);
  const node = profile && pool.nodes().find(n => n.usedBy.includes(profile));
  const path = { underlay, adapter: road?.adapter, firstHop: road?.firstHop, virtual: road?.virtual,
    ...(node && { node: node.name, region: node.region }) };
  return { rule, name, path, next, ...(limit ? { limited: { ...limit, used: pool.usage.spent(underlay, choice.key) } } : {}) };
}

export function trafficView(pool: NetworkPool, settings: NetworkOptions, adapters: Adapters, days?: number) {
  const usage = pool.usage, day = usage.date(), configured = roadsFor(settings, adapters);
  const view = (date: string, rows: ReturnType<typeof usage.today>) => {
    const data = rows.filter(r => r.day === date);
    if (date === day) for (const { underlay } of configured) {
      if (!data.some(r => r.underlay === underlay)) data.push({ day, underlay, rule: '', upload: 0, download: 0 });
    }
    return { day: date, roads: data.map(({ underlay: road, rule, upload: up, download: down }) => {
      const adapter = configured.find(r => r.underlay === road);
      const index = settings.rules?.findIndex(r => ruleKey(r) === rule) ?? -1;
      const row = settings.rules?.[index];
      const limit = row && row.underlay === road && row.limit;
      const used = up + down;
      return { road, up, down, adapter: adapter?.adapter, virtual: adapter?.virtual, rule: index >= 0 ? index + 1 : undefined,
        ...(limit ? { limit: { ...limit, used } } : {}), ...(usage.error ? { unmetered: true } : {}) };
    }) };
  };
  const history = days && usage.history(days);
  return { ...view(day, usage.today()), ...(history ? { days: [...new Set(history.map(r => r.day))].sort().reverse().map(d => view(d, history)) } : {}),
    unmetered: ['health', 'feed', 'dns', 'browser-bypass', 'non-pool'] };
}
