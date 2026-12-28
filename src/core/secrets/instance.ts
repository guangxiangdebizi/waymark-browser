import { dirname, join, resolve } from 'node:path';
import type { AppConfig } from '../options.js';
import { SecretStore } from './SecretStore.js';

const stores = new Map<string, SecretStore>();

/** The secret store of an instance, beside its settings file. One per process and folder; making it touches nothing. */
export function secretsOf(config: Pick<AppConfig, 'settingsFile'>): SecretStore {
  return secretStoreAt(join(dirname(resolve(config.settingsFile)), 'secrets'));
}

export function secretStoreAt(root: string): SecretStore {
  let store = stores.get(root);
  if (!store) stores.set(root, store = new SecretStore(root));
  return store;
}

/** Tests give a folder a store with a key store of their own. */
export function useSecretStore(store: SecretStore): void { stores.set(store.root, store); }
