import { app, type Session } from 'electron';
import { join } from 'node:path';
import { cacheSwitches } from '../browser/engine/cacheLimits.js';
import { hygieneSettings, type HygieneOptions } from '../core/options.js';
import { folderBytes } from '../core/state/profileCaches.js';

const FIRST_LOOK_MS = 60_000, LOOK_EVERY_MS = 3_600_000;

/**
 * Keep the caches of the desktop app's sessions within `browser.hygiene.diskCacheBytes` (#89). Before the app is ready.
 * Electron holds the page cache of every session to the start option, also one that is too large already. The compiled
 * scripts are not covered by it, so they are looked at now and then and emptied, through the session as it is open.
 */
export function limitSessionCaches(config: { browser: { hygiene?: HygieneOptions } }): void {
  const limit = hygieneSettings(config).diskCacheBytes;
  if (!(limit > 0)) return;
  for (const [name, value] of cacheSwitches(config)) app.commandLine.appendSwitch(name, value);
  const sessions = new Set<Session>();
  const look = async () => {
    for (const session of sessions) {
      if (session.storagePath && await folderBytes(join(session.storagePath, 'Code Cache'), limit) > limit) await session.clearCodeCaches({}).catch(() => undefined);
    }
  };
  app.on('session-created', session => { sessions.add(session); });
  setTimeout(() => { void look(); setInterval(() => void look(), LOOK_EVERY_MS).unref(); }, Number(process.env.WAYMARK_CACHE_LOOK_MS ?? FIRST_LOOK_MS)).unref();
}
