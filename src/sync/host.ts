import { join } from 'node:path';
import { hostOsFamily } from '../core/personaSpec.js';
import { secretsOf } from '../core/secrets/instance.js';
import { forgetSignIns } from '../browser/cookies/engineCookies.js';
import { readClosedJar } from '../browser/cookies/cdpJar.js';
import { savedSignIns } from '../browser/cookies/savedSignIns.js';
import { liveBrowsers, type LiveBrowser } from '../browser/engine/attachedBrowser.js';
import { endedCleanly } from '../browser/engine/ownedProcess.js';
import { engineRegistry } from '../browser/engine/EngineProviderRegistry.js';
import { findEngineExecutable } from '../browser/engine/ExternalEngines.js';
import { forgetCookies } from '../browser/hygiene/parkedCookies.js';
import { profileStoreOf, writeProfileEntry } from '../browser/session/ProfileLifecycle.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { DEFAULT_PROFILE, profileDataDir } from '../profiles.js';
import type { ProfileHost, SyncEvent } from './profile.js';

/** The browsers whose data sync can carry: they keep it alike, and open their own cookies over DevTools. */
export const CARRIED = ['chrome', 'edge', 'chromium'] as const;
type Carried = typeof CARRIED[number];
const isCarried = (engine: string): engine is Carried => (CARRIED as readonly string[]).includes(engine);

export const liveOf = (s: RuntimeState, name: string): LiveBrowser | undefined => liveBrowsers().find(live => live.config === s.config && live.profile === name);

/** One profile of this Waymark, for src/sync/profile.ts. */
export function hostOf(s: RuntimeState, name: string, changed: (event: SyncEvent) => void): ProfileHost {
  const { config } = s, own = name !== DEFAULT_PROFILE;
  const executable = (engine: string, folder: string) => engine === 'chromium' && !folder ? s.resolveExecutable() : isCarried(engine) ? findEngineExecutable(engine, engine === 'chromium' ? config.browser.executablePath : undefined) : undefined;
  return {
    get dir() { return profileDataDir(config, name); },
    store: secretsOf(config),
    system: hostOsFamily(),
    options: () => own ? config.profiles?.[name] ?? {} : undefined,
    group: () => own ? profileStoreOf(config).get(name)?.group : undefined,
    saveSettings(options, group) {
      if (!own) return;
      // The next start asks the pool anew: another node, or none.
      s.pool?.setRoute(name, undefined);
      writeProfileEntry(s, name, options);
      profileStoreOf(config).update(name, { group: group ?? '' });
    },
    async browser() {
      if (config.profiles?.[name]?.browserMode === 'kernel') throw new Error('A local kernel profile cannot be synced. Restore its original mode first.');
      const external = s.externalEngines.chooseExternal(name, undefined, Boolean(s.driver)), engine = external ?? (s.driver ? 'electron' : 'chromium'), folder = external ? `engine-${external}` : '';
      const exe = executable(engine, folder), version = exe ? (await engineRegistry.probe(engine, exe).catch(() => undefined))?.version : undefined;
      return { engine, folder, ...(version ? { version } : {}) };
    },
    async closedJar(userDir, engine) {
      const exe = executable(engine, userDir === profileDataDir(config, name) ? '' : 'engine');
      if (!exe) throw new Error(`The ${engine} that wrote the cookies of ${name} is not installed any more`);
      return await readClosedJar(exe, userDir);
    },
    endedCleanly: (folder, since) => endedCleanly(undefined, join(profileDataDir(config, name), folder), Date.parse(since)),
    keepsCookies: async () => await savedSignIns().check() !== 'fails',
    forgetCookies() { forgetCookies(s.config, name); forgetSignIns(config, name); },
    // Not one that is about to open: that asks here itself.
    inUse: () => Boolean(liveOf(s, name)),
    changed
  };
}
