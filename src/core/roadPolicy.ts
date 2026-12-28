import { z } from 'zod';
import { createHash } from 'node:crypto';
import { WaymarkError } from '../errors.js';

const label = z.string().trim().min(1).regex(/^[^\x00-\x1f@/]+$/);
const hopName = z.string().regex(/^[\p{L}\p{N}_.-]+$/u);
const hop = z.union([
  z.strictObject({ type: z.enum(['http', 'socks5']), port: z.number().int().min(1).max(65535) }),
  z.strictObject({ node: label })
]);
const suffix = z.string().trim().toLowerCase().regex(/^(?:[a-z0-9-]+\.)*[a-z0-9-]+$/);
const condition = z.strictObject({
  profile: z.string().regex(/^[a-z0-9_-]{1,32}$/).optional(),
  kind: z.enum(['anonymous', 'account']).optional(),
  purpose: z.enum(['browser', 'download']).optional(),
  virtual: z.boolean().optional(),
  domainSuffix: z.union([suffix, z.array(suffix).nonempty()]).optional()
});
const rule = z.strictObject({
  name: label.optional(), enabled: z.boolean().optional(), when: condition.optional(),
  underlay: z.string(), fallback: z.array(z.string()).optional(),
  limit: z.strictObject({ bytesPerDay: z.number().int().positive(), then: z.enum(['stop', 'next']) }).optional()
});
export type RoadRule = z.infer<typeof rule>;
export type FirstHop = z.infer<typeof hop>;
export interface Policy {
  rules?: RoadRule[];
  hops?: Record<string, FirstHop>;
  trafficDays?: number;
  underlay?: string;
  profileUnderlays?: Record<string, string>;
}

export function invalid(reason: string, data: Record<string, unknown> = {}): never {
  throw new WaymarkError('USAGE', 'Invalid network policy: ' + reason + '.', { reason, ...data });
}

export function checkRoad(road: unknown, hops: Policy['hops'], position?: number, allowBlock = false): string {
  if (typeof road === 'string') {
    if (/^(system|direct|interface:[^\x00-\x1f@/]+)$/.test(road) || allowBlock && road === 'block') return road;
    if (road.startsWith('via:') && Object.hasOwn(hops ?? {}, road.slice(4))) return road;
  }
  return invalid('rule-road', { rule: position, road });
}

export function policyOf(data: Policy): Policy {
  const result: Policy = {};
  if (data.hops !== undefined) {
    const parsed = z.record(hopName, hop).safeParse(data.hops);
    if (!parsed.success) {
      const name = hopName.safeParse(parsed.error.issues[0].path[0]);
      invalid('rule-hop', name.success ? { hop: name.data } : {});
    }
    result.hops = parsed.data;
  }
  if (data.trafficDays !== undefined) {
    if (!Number.isSafeInteger(data.trafficDays) || data.trafficDays < 1) invalid('rule-limit');
    result.trafficDays = data.trafficDays;
  }
  if (data.underlay !== undefined) result.underlay = checkRoad(data.underlay, result.hops);
  if (data.profileUnderlays !== undefined) {
    const map = z.record(z.string().regex(/^[a-z0-9_-]{1,32}$/), z.string()).safeParse(data.profileUnderlays);
    if (!map.success) invalid('rule-road');
    for (const path of Object.values(map.data)) checkRoad(path, result.hops);
    result.profileUnderlays = map.data;
  }
  if (data.rules === undefined) return result;
  if (!Array.isArray(data.rules)) invalid('rule-condition');
  const names = new Set<string>();
  result.rules = data.rules.map((raw, i) => {
    const parsed = rule.safeParse(raw), index = i + 1;
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const key = issue.code === 'unrecognized_keys' ? issue.keys[0] : issue.path[0] === 'when' ? issue.path[1] : issue.path[0];
      invalid(issue.path[0] === 'limit' ? 'rule-limit' : 'rule-condition', { rule: index, key });
    }
    const row = parsed.data;
    if (row.name && names.has(row.name)) invalid('rule-condition', { rule: index, key: 'name' });
    if (row.name) names.add(row.name);
    for (const road of [row.underlay, ...row.fallback ?? []]) checkRoad(road, result.hops, index, true);
    if (row.limit && (row.underlay === 'block' || row.limit.then === 'next' && !row.fallback?.length)) invalid('rule-limit', { rule: index });
    return row;
  });
  return result;
}

export const presets = [
  { id: 'system', underlay: 'system', rules: [] },
  { id: 'no-vpn', underlay: 'direct', rules: [{ underlay: 'direct' }] },
  { id: 'save-vpn', underlay: 'direct', rules: [
    { when: { purpose: 'download' }, underlay: 'direct' },
    { underlay: 'direct', fallback: ['system'] }
  ] },
  { id: 'through', underlay: 'via:first', needs: 'hop', rules: [{ underlay: 'via:first' }] }
];

/** A rename or reorder must not replenish a budget. A list of suffixes is a set. */
export function ruleKey(row?: RoadRule) {
  if (!row) return '';
  const { domainSuffix, ...when } = row.when ?? {};
  const suffixes = domainSuffix ? [...new Set([domainSuffix].flat())].sort() : [];
  return createHash('sha256').update(JSON.stringify([row.underlay, Object.entries(when).sort(), suffixes])).digest('hex');
}

export interface Context { profile?: string; anonymous?: boolean; purpose?: 'browser' | 'download'; host?: string; virtual?: boolean }

export function decide(policy: Policy, context: Context) {
  const { profile, anonymous, virtual, host, purpose = 'browser' } = context;
  const target = host?.toLowerCase().replace(/\.$/, '');
  const index = policy.rules?.findIndex(({ enabled, when: w = {} }) => {
    if (enabled === false || w.profile && w.profile !== profile || w.purpose && w.purpose !== purpose) return false;
    if (w.kind && w.kind !== (anonymous ? 'anonymous' : 'account') || w.virtual !== undefined && w.virtual !== virtual) return false;
    if (!w.domainSuffix) return true;
    return [w.domainSuffix].flat().some(s => target === s || target?.endsWith('.' + s));
  }) ?? -1;
  const match = policy.rules?.[index];
  const override = profile && Object.hasOwn(policy.profileUnderlays ?? {}, profile) ? policy.profileUnderlays![profile] : undefined;
  return { rule: match && index + 1, key: ruleKey(match), name: match?.name, limit: match?.limit, underlay: match?.underlay ?? override ?? policy.underlay ?? 'system', next: match?.fallback ?? [] };
}
