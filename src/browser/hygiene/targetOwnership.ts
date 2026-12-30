import type { Page } from 'playwright-core';
import { originsUnderWay } from '../session/nextDocument.js';

export interface CdpTarget { targetId: string; type: string; url: string }

/** Surfaces the browser itself opens (new tab page, side panels, built-in extensions). How many differs by platform and build. */
const BROWSER_URL = /^(?:devtools|chrome|chrome-extension|chrome-untrusted|edge):\/\//i;
/** Targets that each hold a renderer or worker process of their own (iframes share their page's or are counted apart). */
const RENDERERS = new Set(['page', 'background_page', 'service_worker', 'shared_worker', 'app', 'webview']);
const WORKERS = new Set(['service_worker', 'shared_worker']);

export const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

/** What is in use in one browser: its tabs, and the origins their documents and frames come from, or are about to: a worker that is ended while it fetches the document of a visit leaves that visit hanging (#410). */
export interface LiveTargets { pages: ReadonlySet<string>; origins: ReadonlySet<string> }

export async function liveTargets(pages: Page[], targetIdOf: (page: Page) => Promise<string | undefined>): Promise<LiveTargets> {
  const ids = await Promise.all(pages.map(targetIdOf));
  const urls = pages.flatMap(page => [page.url(), ...(page.frames?.() ?? []).map(frame => frame.url())]);
  return { pages: new Set(ids.filter(id => id !== undefined && id !== '') as string[]), origins: new Set([...urls.map(originOf), ...pages.flatMap(originsUnderWay)].filter(Boolean)) };
}

/**
 * Whose a target is (#171). `browser`: its own surface, never ours to count or close. `live`: a tab, or a worker of a
 * document some tab shows. `unowned`: a renderer of web content that nothing uses. Frames belong to their page.
 */
export function ownership(target: CdpTarget, live: LiveTargets): 'browser' | 'live' | 'unowned' {
  if (BROWSER_URL.test(target.url)) return 'browser';
  if (!RENDERERS.has(target.type)) return 'live';
  return (WORKERS.has(target.type) ? live.origins.has(originOf(target.url)) : live.pages.has(target.targetId)) ? 'live' : 'unowned';
}

export interface TargetCensus {
  engines: number; pages: number; iframes: number; serviceWorkers: number; sharedWorkers: number;
  /** Surfaces of the browser itself; in none of the other numbers. */
  browserSurfaces: number;
  /** Renderers and workers of web content, by profile. */
  byProfile: Record<string, number>;
  /** Of these, the ones nothing uses that outlived the grace period and could not be closed: `type scheme` -> count. */
  unowned: Record<string, Record<string, number>>;
}
export const emptyCensus = (): TargetCensus => ({ engines: 0, pages: 0, iframes: 0, serviceWorkers: 0, sharedWorkers: 0, browserSurfaces: 0, byProfile: {}, unowned: {} });

export function countTarget(census: TargetCensus, profile: string, target: CdpTarget, delta = 1): void {
  if (BROWSER_URL.test(target.url)) { census.browserSurfaces += delta; return; }
  if (target.type === 'page') census.pages += delta;
  else if (target.type === 'iframe') census.iframes += delta;
  else if (target.type === 'service_worker') census.serviceWorkers += delta;
  else if (target.type === 'shared_worker') census.sharedWorkers += delta;
  if (RENDERERS.has(target.type)) census.byProfile[profile] = (census.byProfile[profile] ?? 0) + delta;
}

export function countUnowned(census: TargetCensus, profile: string, target: CdpTarget): void {
  const kind = `${target.type} ${/^[a-z][a-z0-9+.-]*:/i.exec(target.url)?.[0].toLowerCase() ?? 'no address'}`;
  const kinds = census.unowned[profile] ??= {};
  kinds[kind] = (kinds[kind] ?? 0) + 1;
}
export const unownedCount = (census: TargetCensus, profile: string): number => Object.values(census.unowned[profile] ?? {}).reduce((sum, count) => sum + count, 0);
