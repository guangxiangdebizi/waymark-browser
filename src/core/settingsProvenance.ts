import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig, ProfileOptions } from './options.js';
import { fromRoot } from './paths.js';

/**
 * Which runtime settings files this Waymark read, and the one file `profiles --configure` writes (issue #55).
 *
 * Settings files apply in order: in the desktop app with the default settingsFile, the fallback `data/settings.json`
 * first and `data/electron-settings.json` second; otherwise only the configured settingsFile. `profiles` merges by
 * name: a name in a later file replaces the earlier entry whole, and names only in the earlier file stay available.
 * Writes always go to the configured settingsFile, never to the fallback. Only file paths and profile names are
 * reported, never settings values.
 */
export interface SettingsLayer { file: string; profiles: string[]; readable: boolean }
export interface SettingsProvenance {
  /** The file profile changes are written to (created on the first write when it does not exist yet). */
  writeTarget: string;
  writeTargetExists: boolean;
  /** The settings files read at startup, in the order they apply (later wins), with the profile names each declares. */
  layers: SettingsLayer[];
  /** Profile names declared in an earlier file whose entry a later file replaces. */
  shadowed: Array<{ profile: string; file: string; by: string }>;
  /** Keys of the configuration and settings files that have no effect (#138). */
  problems?: string[];
}

/** The settings files this mode reads, in the order they apply; they need not exist. */
export function settingsCandidates(config: Pick<AppConfig, 'settingsFile' | 'mode'>): string[] {
  const fallback = config.mode === 'desktop' && config.settingsFile === './data/electron-settings.json' ? ['./data/settings.json'] : [];
  return [...fallback, ...(config.settingsFile ? [config.settingsFile] : [])];
}

/** Profiles the configuration files declared before any settings file applied (#79): what stays when a settings file drops one. */
const declared = new WeakMap<object, Record<string, ProfileOptions>>();
export function noteDeclaredProfiles(config: Pick<AppConfig, 'profiles'>): void { declared.set(config, { ...config.profiles }); }
export function declaredProfiles(config: Pick<AppConfig, 'profiles'>): Record<string, ProfileOptions> | undefined { return declared.get(config); }

/** The file runtime settings changes are written to: the configured settingsFile, resolved as the writers resolve it. */
export function settingsWriteTarget(config: Pick<AppConfig, 'settingsFile'>): string {
  return fromRoot(config.settingsFile);
}

/**
 * The settings files loadConfig applied. configProvenance.sources lists the config layers (defaults, the mode's file,
 * config/local.json when found) followed by the settings files in the order they were applied.
 */
export function appliedSettingsFiles(config: Pick<AppConfig, 'settingsFile' | 'configProvenance'>): string[] {
  const provenance = config.configProvenance;
  if (!provenance) return existsSync(settingsWriteTarget(config)) ? [settingsWriteTarget(config)] : [];
  return provenance.sources.slice(provenance.localFound ? 3 : 2).map(file => resolve(file));
}

function profileNames(file: string): { profiles: string[]; readable: boolean } {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) as { profiles?: unknown };
    const profiles = data && typeof data.profiles === 'object' && data.profiles && !Array.isArray(data.profiles) ? Object.keys(data.profiles) : [];
    return { profiles, readable: true };
  } catch { return { profiles: [], readable: false }; }
}

export function settingsProvenance(config: Pick<AppConfig, 'settingsFile' | 'configProvenance'>): SettingsProvenance {
  const writeTarget = settingsWriteTarget(config);
  const layers = appliedSettingsFiles(config).map(file => ({ file, ...profileNames(file) }));
  const shadowed: SettingsProvenance['shadowed'] = [];
  layers.forEach((layer, at) => {
    for (const profile of layer.profiles) {
      const by = layers.slice(at + 1).findLast(later => later.profiles.includes(profile));
      if (by) shadowed.push({ profile, file: layer.file, by: by.file });
    }
  });
  const problems = config.configProvenance?.problems?.map(item => item.message);
  return { writeTarget, writeTargetExists: existsSync(writeTarget), layers, shadowed, ...(problems?.length ? { problems } : {}) };
}
