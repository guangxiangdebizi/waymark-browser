import { fromRoot } from '../config.js';
import { WaymarkError } from '../errors.js';
import type { AppConfig } from '../types.js';

export function assertPageScriptsAllowed(config: AppConfig): void {
  if (!config.browser.allowPageScripts) {
    // Name the files this instance really reads: a loadConfig override or a fixture may have moved both.
    const localFile = config.configProvenance?.local ?? fromRoot('config/local.json');
    const settingsFile = fromRoot(config.settingsFile);
    throw new WaymarkError('PAGE_SCRIPTS_OFF', `Page scripts are off. Set browser.allowPageScripts to true in ${localFile} (shared overrides) and check that ${settingsFile} (runtime settings, read last) does not override it; then restart Waymark. Without scripts, use read and snapshot.`, { howToEnable: { browser: { allowPageScripts: true } }, localFile, settingsFile });
  }
}
