import { host } from '../../platform.js';
import { dirname, join, resolve } from 'node:path';
import type { AppConfig } from '../../types.js';
import { keepsNoSignIns, profileSettings } from '../../profiles.js';
import { isVisitorName } from '../../core/collectOptions.js';
import { networkSettings } from '../../core/networkSettings.js';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { POOL_NODES } from '../../core/secrets/artifacts.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { readOptional, type SecretStore } from '../../core/secrets/SecretStore.js';
import { giveFarHostsTime } from './dial.js';
import { nodeExits } from './exits.js';
import type { NodeCache } from './nodeStore.js';
import { NetworkPool, type NodeChange } from './Pool.js';

/** The pool's nodes, sealed. `nodes.json` is there only while an older version's copy could not be sealed. */
export function nodeCache(store: SecretStore, root: string): NodeCache {
  const file = join(root, POOL_NODES);
  return { read: () => store.read(file, 'pool-nodes') ?? readOptional(join(root, 'nodes.json')), write: nodes => store.write(file, 'pool-nodes', nodes) };
}
/** The nodes of lists that anybody can read, as they are there, for a start before their page has been read. */
function listCache(root: string): NodeCache {
  const file = join(root, 'public-nodes.json');
  return { read: () => readOptional(file), write: nodes => atomicWriteFileSync(file, nodes) };
}

export function createNetworkPool(config: AppConfig, log: NonNullable<ConstructorParameters<typeof NetworkPool>[3]>['log']): NetworkPool {
  giveFarHostsTime();
  const selectors = new Map<string, string>();
  for (const [profile, { proxy }] of profileSettings(config).profiles) if (proxy?.kind === 'pool') selectors.set(profile, proxy.selector);
  const root = join(dirname(resolve(config.settingsFile)), 'network');
  return new NetworkPool(root, config.network ?? networkSettings(undefined), selectors, {
    adapters: host.adapters,
    timezone: (config as AppConfig & { uiTimezone?: string }).uiTimezone,
    log, cache: nodeCache(secretsOf(config), root), lists: listCache(root), exits: nodeExits(config), anonymous: profile => keepsNoSignIns(config, profile), idle: [...selectors.keys()].filter(isVisitorName)
  });
}

/** The pool as the desktop shell offers it to the runtime (RuntimeDriver's pool members). */
export const poolBridge = (pool: NetworkPool) => ({
  poolSelection: (profile: string) => pool.selected(profile),
  poolRegion: (profile: string) => pool.region(profile),
  poolEndpoint: (profile: string) => pool.endpoint(profile),
  poolStatus: () => pool.status(),
  poolRotate: (profile: string) => pool.rotate(profile),
  /** The pool itself, for what changes it while it runs: feeds, nodes and which profile leaves through which. */
  poolControl: () => pool,
  onPoolChange: (listener: (change: NodeChange) => void) => pool.onChange(listener)
});
export type PoolBridge = ReturnType<typeof poolBridge>;
