import { hygieneSettings, type HygieneOptions } from '../../core/options.js';
import { trimCaches } from '../../core/state/profileCaches.js';

type Limits = { browser: { hygiene?: HygieneOptions } };

/** Start options that keep each cache of a Chromium browser within `browser.hygiene.diskCacheBytes` (#89). */
export function cacheSwitches(config: Limits): Array<[name: string, value: string]> {
  const bytes = hygieneSettings(config).diskCacheBytes;
  return bytes > 0 ? [['disk-cache-size', String(Math.floor(bytes))], ['media-cache-size', String(Math.floor(bytes))]] : [];
}

/** The same limit for Firefox and Camoufox, which count in KB and otherwise choose by the free space of the disk. */
export function geckoCachePrefs(config: Limits): Record<string, number | boolean> {
  const bytes = hygieneSettings(config).diskCacheBytes;
  return bytes > 0 ? { 'browser.cache.disk.smart_size.enabled': false, 'browser.cache.disk.capacity': Math.max(1, Math.floor(bytes / 1024)) } : {};
}

/**
 * After the browser of a data folder has closed: empty what is far over the limit all the same. Some browsers do not
 * hold every cache to the start options, and one that grew before there was a limit stays large for long. Twice the
 * limit, because a browser goes over it by itself for a while and a cache in good order must not be lost at each close.
 */
export async function keepCachesInLimits(config: Limits, folder: string): Promise<void> {
  const bytes = hygieneSettings(config).diskCacheBytes;
  if (bytes > 0) await trimCaches(folder, bytes * 2).catch(() => undefined);
}
