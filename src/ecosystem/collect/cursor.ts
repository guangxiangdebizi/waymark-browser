import type { SiteRoute } from '../../core/plaza/sitePack.js';
import { atPath } from '../../core/plaza/values.js';

type Progress = 'next' | 'end' | 'limit' | 'missing' | 'repeated';

/** Only evidence returned by the document advances the list. Never replay a request. */
export function progress(data: unknown[], cursor: NonNullable<SiteRoute['cursor']>, pages: number): Progress {
  const seen = new Set<string>();
  for (const item of data) {
    const more = atPath(item, cursor.more)[0], next = atPath(item, cursor.next)[0];
    if (more === false || more === 0 || more === '0') return 'end';
    if (![true, 1, '1'].includes(more as number) || next == null || !String(next)) return 'missing';
    if (seen.has(String(next))) return 'repeated';
    seen.add(String(next));
    if (seen.size >= pages) return 'limit';
  }
  return data.length ? 'next' : 'missing';
}
