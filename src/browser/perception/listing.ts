import type { Page } from 'playwright-core';

/** What a page that lists entries says about them: when they were published, and how many there are. */
export interface Listing { published: string[]; total?: number }

const MOST = 200;
const DATE = /^\d{4}-\d\d-\d\d(?:T[\d:.+Z-]+)?$/;

/** Dates of entries and the number of them, from JSON-LD. A profile page states the number as the author's own WriteActions. */
export function listingOf(blocks: string[], times: string[]): Listing {
  const published = new Set(times.filter(value => DATE.test(value))), totals = new Set<number>();
  const pending: unknown[] = blocks.flatMap(block => { try { return [JSON.parse(block)]; } catch { return []; } });
  for (let left = 20_000; pending.length && left > 0; left--) {
    const value = pending.pop();
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>, date = item.datePublished ?? item.uploadDate;
    if (typeof date === 'string' && DATE.test(date)) published.add(date);
    for (const counter of [item.agentInteractionStatistic].flat() as Array<Record<string, unknown> | undefined>) {
      const kind = counter?.interactionType, name = typeof kind === 'object' && kind ? (kind as Record<string, unknown>)['@type'] : kind, count = Number(counter?.userInteractionCount);
      if (/(?:^|\/)WriteAction$/.test(String(name)) && Number.isSafeInteger(count) && count >= 0) totals.add(count);
    }
    for (const child of Object.values(item)) if (child && typeof child === 'object') pending.push(child);
  }
  // Two different totals: the page is about more than one author.
  return { published: [...published].slice(0, MOST), ...(totals.size === 1 ? { total: [...totals][0] } : {}) };
}

export async function readListing(page: Page): Promise<Listing> {
  const { blocks, times } = await page.evaluate(() => {
    const blocks = [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 32).map(node => node.textContent ?? '').filter(text => text.length < 256_000);
    return { blocks, times: [...document.querySelectorAll('time[datetime]')].slice(0, 400).map(node => node.getAttribute('datetime')!.trim()) };
  });
  return listingOf(blocks, times);
}
