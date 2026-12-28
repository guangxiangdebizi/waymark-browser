import type { AppConfig } from '../options.js';
import { retryCleanups } from '../profileCleanup.js';
import { describeProtection, protectStoredSecrets } from '../secrets/protect.js';
import { startState } from './upgrade.js';

/**
 * Before anything uses what is stored: its form first (upgrade.ts), then its secrets (secrets/protect.ts), then the
 * profile folders whose removal did not finish (profileCleanup.ts). Returns what to print; how the removals end is
 * printed when they do.
 */
export function openStores(config: AppConfig): string[] {
  const lines = [...startState(config), ...describeProtection(protectStoredSecrets(config))];
  void retryCleanups(config).then(results => {
    for (const result of results) {
      if (result.removed) console.log(`Waymark removed the folder of profile ${result.profile}, which an earlier start could not remove.`);
      else if (result.error) console.log(`The folder of profile ${result.profile} is still to be removed: ${result.error}`);
    }
  }, (error: unknown) => { console.log(`Waymark could not open the profile store: ${error instanceof Error ? error.message : String(error)}`); });
  return lines;
}
