import { appendFileSync, createReadStream, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { BrowserContext, Page } from 'playwright-core';
import { callSignal } from '../../core/callSignal.js';
import { throwIfUserAborted } from '../../core/abortRegistry.js';
import { IDB_PAGE } from './idbPage.js';

/** IndexedDB of one site, from a page of it to a file and from a file into a page of it (#87). */
interface Shape { name: string; version: number; stores: Array<{ name: string }> }
interface Part { rows: unknown[]; left: Record<string, number>; next?: unknown }
/** A database that was read: its file has the shape in the first line and records in the others. */
export interface SavedDatabase { name: string; file: string; records: number; /** What could not leave the browser, by reason. */ left?: Record<string, number> }

/** The most characters of records that are asked of a page in one answer; a record is never cut, so one may be larger. */
const ANSWER_CHARS = 4_000_000;

/** An answer is some megabytes at most, so a page that takes longer than this waits for something that does not come. */
const ANSWER_MS = 60_000;

const ask = async <T>(page: Page, method: string, given?: unknown): Promise<T> => {
  throwIfUserAborted(callSignal());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the browser did not answer about its databases in time')), ANSWER_MS); });
  const answer = page.evaluate(async ({ code, method, given }) => {
    const answer = await (0, eval)(code)[method](given);
    return JSON.stringify(answer === undefined ? null : answer);
  }, { code: IDB_PAGE, method, given });
  try { return JSON.parse(await Promise.race([answer, late])) as T; } finally { clearTimeout(timer); answer.catch(() => undefined); }
};

/** A page of an origin that Waymark answers itself: no request reaches the site, and nothing of the site runs in it. */
export async function blankPageOf(context: BrowserContext, origin: string, onPage?: (page: Page) => void): Promise<Page> {
  const page = await context.newPage();
  onPage?.(page);
  try { await makeBlank(context, page, origin); return page; } catch (error) { await page.close().catch(() => undefined); throw error; }
}
export async function makeBlank(context: BrowserContext, page: Page, origin: string): Promise<void> {
  // A service worker of the site would answer in our place, with a page that runs the site's scripts. Firefox has no DevTools session for this.
  const cdp = await context.newCDPSession(page).catch(() => undefined);
  await cdp?.send('Network.enable').then(() => cdp.send('Network.setBypassServiceWorker', { bypass: true })).catch(() => undefined);
  const at = `${origin}/**`;
  await page.route(at, route => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title></title>' }));
  try { await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' }); }
  finally { await page.unroute(at).catch(() => undefined); await cdp?.detach().catch(() => undefined); }
}

export const databasesOf = (page: Page): Promise<string[]> => ask<string[]>(page, 'names');

/** Writes one database of the page's site to a file. The shape comes first, so that a file that breaks off is no database. */
export async function saveDatabase(page: Page, name: string, file: string): Promise<SavedDatabase> {
  const shape = await ask<Shape>(page, 'shape', name), left: Record<string, number> = {};
  writeFileSync(file, `${JSON.stringify(shape)}\n`, { mode: 0o600 });
  let records = 0;
  for (const { name: store } of shape.stores) {
    let count = 1;
    for (let after: unknown; ;) {
      const part = await ask<Part>(page, 'part', { name, store, after, count });
      const text = JSON.stringify([store, part.rows]);
      if (part.rows.length) appendFileSync(file, `${text}\n`);
      records += part.rows.length;
      for (const [reason, times] of Object.entries(part.left)) left[reason] = (left[reason] ?? 0) + times;
      if (part.next === undefined) break;
      after = part.next;
      // Begins with one record and grows while the answers stay small.
      count = Math.max(1, Math.min(10_000, Math.floor(count * Math.min(8, ANSWER_CHARS / text.length))));
    }
  }
  return { name, file, records, ...(Object.keys(left).length ? { left } : {}) };
}

/** Puts a saved database in the place of the one of its name. */
export async function loadDatabase(page: Page, { name, file }: SavedDatabase): Promise<void> {
  let begun = false;
  for await (const line of createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
    if (!line) continue;
    if (!begun) { await ask(page, 'make', JSON.parse(line)); begun = true; continue; }
    const [store, rows] = JSON.parse(line) as [string, unknown[]];
    await ask(page, 'put', { name, store, rows });
  }
  if (!begun) throw new Error('the copy of the database is empty');
}
export const dropDatabase = (page: Page, name: string): Promise<void> => ask(page, 'drop', name);
