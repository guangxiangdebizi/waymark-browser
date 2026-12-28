import { readEngineMode, writeEngineMode } from '../../core/engineState.js';
import type { AppConfig, ProfileOptions } from '../../core/options.js';
import { profileDataDir } from '../../profiles.js';
import type { RuntimeState } from './RuntimeState.js';

/** Forget what was observed about a profile's route and identity: the next launch or listing looks again. */
export function invalidateProfileCaches(s: RuntimeState, name: string): void {
  s.egressHealth?.forgetProfile(name);
  s.profileReport?.invalidate(name);
  s.authProbes?.delete(name);
}

/** A profile set to an engine other than Electron is no longer pinned to Electron by its first-start decision (#90). */
export function noteConfiguredEngine(config: AppConfig, name: string, options: ProfileOptions): void {
  if (!config.browser?.userDataDir || !options.engine || options.engine === 'electron') return;
  const dir = profileDataDir(config, name);
  if (readEngineMode(dir)?.engine === 'electron') writeEngineMode(dir, 'auto', 'config-explicit');
}
