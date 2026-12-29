import { existsSync, readFileSync } from 'node:fs';
import { usage } from '../errors.js';
import type { AppConfig } from './options.js';
import { secretsOf } from './secrets/instance.js';
import { saveSettings } from './secrets/settingsSecrets.js';
import { settingsWriteTarget } from './settingsProvenance.js';

export type StoredSettings = Record<string, any>;

/**
 * The settings file as it is at this moment; one that is not there is empty. Whoever changes a setting starts from here, so
 * what somebody wrote into the file since the start is kept. One that does not read is refused: taken for an empty one,
 * every account in it would be gone with the next change.
 */
export function readSettingsFile(file: string): StoredSettings {
  if (!existsSync(file)) return {};
  let data: unknown;
  try { data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch (error) { throw usage(`The settings file ${file} does not read (${error instanceof Error ? error.message : String(error)}). Nothing was changed. Correct it, then try again.`); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw usage(`The settings file ${file} holds no settings: it has to be one JSON object. Nothing was changed.`);
  return data as StoredSettings;
}

/**
 * Changes in the settings file what `edit` names, and nothing else. A value that merely holds in this process does not
 * belong there: it may come from another file, or be somebody's choice until the next start.
 */
export function changeSettings(config: Pick<AppConfig, 'settingsFile'>, edit: (settings: StoredSettings) => void): void {
  const file = settingsWriteTarget(config), settings = readSettingsFile(file);
  edit(settings);
  saveSettings(secretsOf(config), file, settings);
}
