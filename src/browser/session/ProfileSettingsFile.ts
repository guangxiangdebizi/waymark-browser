import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { usage } from '../../errors.js';
import { DEFAULT_PROFILE } from '../../profiles.js';
import type { RuntimeState } from './RuntimeState.js';

/** The settings file a profile change writes to, as it is now (#55, #79). */
export function readSettings(file: string) {
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data) || (data.profiles !== undefined &&
    (!data.profiles || typeof data.profiles !== 'object' || Array.isArray(data.profiles)))) {
    throw usage('Invalid local profile settings.');
  }
  return data;
}

export function assertWritableSettings(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  readSettings(file);
  accessSync(dirname(file), constants.W_OK);
  if (existsSync(file)) accessSync(file, constants.W_OK);
}

/** Whether a profile has a tab open, parked or in an external browser: then nothing may close its browser. */
export function hasActiveTabs(s: RuntimeState, name: string): boolean {
  for (const [id, page] of s.pages) {
    if (!page.isClosed() && (s.pageProfiles?.get(id) ?? DEFAULT_PROFILE) === name) return true;
  }
  for (const tab of s.parked?.values() ?? []) {
    if (tab.profile === name) return true;
  }
  return (s.externalEngines?.activeState?.(name)?.openTabs ?? 0) > 0;
}
