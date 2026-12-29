import { join } from 'node:path';
import type { SecretKind } from './SecretCipher.js';
import { isSealedFile } from './SecretStore.js';
import { SYNC_JAR_FILE } from '../syncPorts.js';

/** Where this instance keeps its data: the folder of the settings file, and each profile's own folder. */
export interface SecretPlaces { dataDir: string; profileDirs: string[] }

export const SESSION_COOKIES = 'waymark-session-cookies.enc';
/** Versions up to 0.29 kept the same snapshot in plain text. */
export const PLAIN_SESSION_COOKIES = 'waymark-session-cookies.json';
/** Cookies that a browser of its own does not save (#143, #304). Not a sign of an Electron profile, so a name of its own. */
export const ENGINE_COOKIES = 'waymark-engine-cookies.enc';
/** Everything in a profile's folder that signs it in again: gone when the profile becomes another device. */
export const COOKIE_SNAPSHOTS: readonly string[] = [SESSION_COOKIES, PLAIN_SESSION_COOKIES, ENGINE_COOKIES, SYNC_JAR_FILE];
/** Passphrases and passwords of the places profiles are synced to (#123). */
export const SYNC_SECRETS = 'sync.enc';
/** Passwords that schedules need (inputSecrets.ts). */
export const INPUT_SECRETS = 'inputs.enc';
export const ASSISTANT_CONNECTIONS = 'assistant.enc';
export const POOL_NODES = 'nodes.enc';
export const LOGIN_VAULT = 'waymark-login.bin';

interface Artifact {
  kind: SecretKind;
  folders(places: SecretPlaces): string[];
  file: string;
  /** The plain-text file that older versions wrote in the same folder. It is sealed at the first start and removed. */
  plain?: string;
}

/**
 * Every file that Waymark seals. Rotation, recovery and the check at the start work from this list and from the key
 * ring's own; a new kind of sealed file is one more entry here, and nothing else has to know about it.
 */
export const ENCRYPTED_ARTIFACT_REGISTRY: readonly Artifact[] = [
  { kind: 'settings', folders: ({ dataDir }) => [join(dataDir, 'secrets')], file: 'settings.enc' },
  { kind: 'pool-nodes', folders: ({ dataDir }) => [join(dataDir, 'network')], file: POOL_NODES, plain: 'nodes.json' },
  { kind: 'session-cookies', folders: ({ profileDirs }) => profileDirs, file: SESSION_COOKIES, plain: PLAIN_SESSION_COOKIES },
  { kind: 'session-cookies', folders: ({ profileDirs }) => profileDirs, file: ENGINE_COOKIES },
  { kind: 'session-cookies', folders: ({ profileDirs }) => profileDirs, file: SYNC_JAR_FILE },
  { kind: 'sync', folders: ({ dataDir }) => [join(dataDir, 'secrets')], file: SYNC_SECRETS },
  { kind: 'settings', folders: ({ dataDir }) => [join(dataDir, 'secrets')], file: INPUT_SECRETS },
  { kind: 'settings', folders: ({ dataDir }) => [join(dataDir, 'secrets')], file: ASSISTANT_CONNECTIONS },
  // Up to 0.29 Electron's safeStorage sealed this file directly; LoginVault seals it again on its first use.
  { kind: 'login-vault', folders: ({ profileDirs }) => profileDirs, file: LOGIN_VAULT }
];

export const sealedArtifacts = (places: SecretPlaces): Array<{ path: string; kind: SecretKind }> =>
  ENCRYPTED_ARTIFACT_REGISTRY.flatMap(({ kind, folders, file }) => folders(places).map(folder => ({ path: join(folder, file), kind }))).filter(({ path }) => isSealedFile(path));

export const plainArtifacts = (places: SecretPlaces): Array<{ plain: string; path: string; folder: string; kind: SecretKind }> =>
  ENCRYPTED_ARTIFACT_REGISTRY.flatMap(({ kind, folders, file, plain }) => plain ? folders(places).map(folder => ({ kind, folder, plain: join(folder, plain), path: join(folder, file) })) : []);
