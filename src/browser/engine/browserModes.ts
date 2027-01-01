import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BROWSER_MODES, type AppConfig, type NewProfileMode, type ProfileOptions } from '../../core/options.js';
import { usage } from '../../errors.js';
import { verifyKernelFile } from './providers/moltskinProvider.js';
import { SYNC_STATE_FILE } from '../../core/syncPorts.js';
import { profileDataDir } from '../../profiles.js';

export type KernelStatus = 'ready' | 'unconfigured' | 'invalid' | 'research-only';

export const modeKernel = (config: AppConfig) => config.browser.modeKernel ?? config.browser.kernel;

/** Never run a program to populate the settings page. A digest is supplied by local configuration only. */
export async function kernelStatus(config: AppConfig): Promise<KernelStatus> {
  const source = modeKernel(config);
  if (!source) return 'unconfigured';
  try {
    if (!source.path || typeof source.path !== 'string') return 'invalid';
    if (existsSync(join(dirname(realpathSync(source.path)), 'waymark-build.json'))) return 'research-only';
    await verifyKernelFile(source);
    return 'ready';
  } catch { return 'invalid'; }
}

export async function requireProfileKernel(config: AppConfig): Promise<void> {
  const status = await kernelStatus(config);
  if (status !== 'ready') throw usage(status === 'research-only'
    ? 'Research builds require a disposable lab directory. Choose compatibility mode for accounts.'
    : 'A verified local browser.modeKernel is required. Check its path and SHA-256, or choose compatibility mode.');
}

export function syncedProfile(config: AppConfig, name: string): boolean {
  return Boolean(config.browser?.userDataDir && existsSync(join(profileDataDir(config, name), SYNC_STATE_FILE)));
}

export function checkedNewProfileMode(value: unknown): NewProfileMode | undefined {
  if (value === undefined || value === 'original') return value;
  const mode = BROWSER_MODES.find(item => item === value);
  if (!mode) throw usage('newProfileMode must be original, compat or kernel.');
  return mode;
}

/** Snapshot the default on creation, never when resolving an existing account. */
export function initialBrowserMode(config: AppConfig, options: ProfileOptions): void {
  const mode = checkedNewProfileMode(config.browser?.newProfileMode);
  if (options.browserMode === undefined && mode && mode !== 'original' && (!options.engine || options.engine === 'auto')) options.browserMode = mode;
}
