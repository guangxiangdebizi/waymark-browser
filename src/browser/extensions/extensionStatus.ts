import type { AppConfig } from '../../core/options.js';
import { resolveEnginePolicy } from '../../profiles.js';
import { findEngineExecutable } from '../engine/ExternalEngines.js';
import { assignedExtensions, extensionLaunch, lastExtensionLaunch, SUGGEST, type ExtensionDiagnostic } from './extensionLaunch.js';
import { ExtensionStore } from './ExtensionStore.js';

/** Before a start: what this profile's extensions will meet, from its engine and the browser that engine finds. */
export async function extensionPreflight(config: AppConfig, profile: string): Promise<ExtensionDiagnostic | undefined> {
  const ids = assignedExtensions(config, profile);
  if (!ids.length) return undefined;
  const engine = resolveEnginePolicy(config, profile);
  const kind = engine === 'auto' ? (findEngineExecutable('chrome') ? 'chrome' : findEngineExecutable('edge') ? 'edge' : 'chromium') : engine;
  if (kind === 'electron' || kind === 'firefox' || kind === 'camoufox') {
    return { reason: 'engine', extensions: ids, suggest: SUGGEST, message: `Profile ${profile} runs in ${kind}, which does not load Chrome extensions. Give it engine edge or chromium: waymark profiles --configure ${profile} --engine edge.` };
  }
  const exe = findEngineExecutable(kind, kind === 'chromium' ? config.browser?.executablePath : undefined);
  return exe ? (await extensionLaunch(config, profile, exe)).diagnostic : undefined;
}

/** The store, and for each profile that lists extensions what its browser loads or why it cannot. */
export async function extensionsStatus(config: AppConfig) {
  const profiles = await Promise.all(Object.keys(config.profiles ?? {}).filter(name => assignedExtensions(config, name).length).map(async profile => {
    const last = lastExtensionLaunch(config, profile), diagnostic = last?.diagnostic ?? await extensionPreflight(config, profile);
    return { profile, extensions: assignedExtensions(config, profile), ...(last ? { loaded: last.loaded, startedAt: last.at } : {}), ...(diagnostic ? { diagnostic } : {}) };
  }));
  return { extensions: new ExtensionStore(config).list(), profiles };
}
