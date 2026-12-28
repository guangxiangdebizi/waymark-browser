import type { Page } from 'playwright-core';

export const metricKeys = ['views', 'comments', 'likes', 'shares', 'downloads', 'plays', 'ratings', 'reviews'] as const;
export type Metric = typeof metricKeys[number];

export interface Metadata extends Partial<Record<Metric, number>> {
  type?: string;
  published?: string;
  duration?: string;
  ambiguous?: boolean;
}

const types = new Set(['VideoObject', 'VideoGame', 'SoftwareApplication', 'WebApplication', 'MobileApplication', 'CreativeWork']);
const metrics = new Map<string, Metric>([
  ['WatchAction', 'views'], ['ViewAction', 'views'], ['LikeAction', 'likes'],
  ['CommentAction', 'comments'], ['ShareAction', 'shares'],
  ['DownloadAction', 'downloads'], ['PlayAction', 'plays']
]);
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [value];
const obj = (value: unknown) => typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
const term = (value: unknown) => typeof value === 'string' ? /^(?:https?:\/\/schema\.org\/)?([A-Za-z]+)$/.exec(value)?.[1] : undefined;

function readCounters(item: Record<string, unknown>, out: Metadata) {
  const counts = new Map<Metric, Set<number>>();
  const record = (key: Metric, raw: unknown) => {
    const count = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return;
    const values = counts.get(key) ?? new Set<number>();
    values.add(count);
    counts.set(key, values);
  };
  for (const value of array(item.interactionStatistic)) {
    const counter = obj(value);
    if ('@type' in counter && term(counter['@type']) !== 'InteractionCounter') continue;
    const kind = counter.interactionType;
    const key = metrics.get(term(obj(kind)['@type'] ?? obj(kind)['@id'] ?? kind) ?? '');
    if (key) record(key, counter.userInteractionCount);
  }
  const ratings = array(item.aggregateRating);
  if (ratings.length === 1) {
    const rating = obj(ratings[0]);
    if (!('@type' in rating) || term(rating['@type']) === 'AggregateRating') {
      record('ratings', rating.ratingCount);
      record('reviews', rating.reviewCount);
    }
  }
  // Repeated equal observations are not additive. Conflicting counters have no trustworthy total.
  for (const [key, values] of counts) if (values.size === 1) out[key] = [...values][0];
}

export function parseMetadata(blocks: string[]): Metadata {
  let primary: { item: Record<string, unknown>; type: string } | undefined;
  let objects = 0;
  for (const block of blocks) {
    let data;
    try { data = JSON.parse(block); } catch { continue; }
    // Only roots, graph entries and explicit main entities can be primary. A nested
    // recommendation can make a page ambiguous, but cannot supply its counters.
    const pending = [{ value: data as unknown, eligible: true }];
    while (pending.length) {
      const { value, eligible } = pending.pop()!;
      if (!value || typeof value !== 'object') continue;
      if (Array.isArray(value)) {
        for (const entry of value) pending.push({ value: entry, eligible });
        continue;
      }
      const item = obj(value);
      const names = new Set(array(item['@type']).map(term));
      for (const type of names) {
        if (!type || !types.has(type)) continue;
        if (++objects > 1) return { ambiguous: true };
        if (eligible) primary = { item, type };
      }
      for (const [key, child] of Object.entries(item)) {
        if (child && typeof child === 'object' && key !== '@context') {
          pending.push({ value: child, eligible: eligible && (key === '@graph' || key === 'mainEntity') });
        }
      }
    }
  }
  if (!primary) return {};
  const { item, type } = primary;
  const out: Metadata = { type };
  const date = item.uploadDate ?? item.datePublished;
  if (typeof date === 'string' && /^\d{4}-\d\d-\d\d(?:T[\d:.+Z-]+)?$/.test(date) && Number.isFinite(Date.parse(date))) out.published = date;
  if (typeof item.duration === 'string' && /^P[T0-9.HMSD]{1,32}$/.test(item.duration)) out.duration = item.duration;
  readCounters(item, out);
  return out;
}

export async function readMetadata(page: Page, origin: string, url: string) {
  const blocks = await page.evaluate(expected => {
    if (location.origin !== expected.origin || location.href !== expected.url) throw new Error('Page changed during metadata collection.');
    const nodes = document.querySelectorAll('script[type="application/ld+json"]');
    let size = 0;
    if (nodes.length > 32) return [];
    const result: string[] = [];
    for (const node of nodes) {
      const value = node.textContent ?? '';
      size += value.length;
      if (size > 256_000) return [];
      result.push(value);
    }
    return result;
  }, { origin, url });
  return parseMetadata(blocks);
}
