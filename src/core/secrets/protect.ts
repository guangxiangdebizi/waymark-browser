import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_PROFILE, profileDataDir, profileNames } from '../../profiles.js';
import { hasSessionCookieSnapshot, readEngineMode } from '../engineState.js';
import type { AppConfig } from '../options.js';
import { fromRoot } from '../paths.js';
import { appliedSettingsFiles } from '../settingsProvenance.js';
import { plainArtifacts, sealedArtifacts, type SecretPlaces } from './artifacts.js';
import { secretsOf } from './instance.js';
import { recoverInterruptedRotation } from './KeyRotation.js';
import { sealedBy, unavailable } from './SecretCipher.js';
import type { SecretStore } from './SecretStore.js';
import { plaintextSecrets, sealSettingsFile } from './settingsSecrets.js';

const folders = (parent: string): string[] => {
  try { return readdirSync(parent, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(parent, entry.name)); } catch { return []; }
};

/** The folders of all profiles, those no longer declared included: their sealed files need the key as well. */
export function secretPlaces(config: AppConfig): SecretPlaces {
  const own = profileNames(config).map(name => profileDataDir(config, name));
  const root = profileDataDir(config, DEFAULT_PROFILE);
  const { profilesRoot } = config.browser;
  const left = [join(root, 'profiles'), ...(profilesRoot ? [fromRoot(profilesRoot), join(fromRoot(profilesRoot), 'profiles')] : [])].flatMap(folders);
  return { dataDir: dirname(resolve(config.settingsFile)), profileDirs: [...new Set([root, ...own, ...left])] };
}

/** An empty snapshot holds no secret, and as a sealed file it would look like a session (core/engineState.ts). */
function worthSealing(plain: string, folder: string, content: string): boolean {
  const data = JSON.parse(content) as { cookies?: unknown[] } | unknown[];
  if (Array.isArray(data)) return data.length > 0;
  return Boolean(data.cookies?.length) && (hasSessionCookieSnapshot(folder) || Boolean(readEngineMode(dirname(plain))));
}

/** Seals the files older versions wrote in plain text. The plain file goes only after the sealed one was read back. */
function sealPlainFiles(store: SecretStore, places: SecretPlaces): string[] {
  const done: string[] = [];
  for (const { plain, path, folder, kind } of plainArtifacts(places)) {
    if (!existsSync(plain)) continue;
    const content = readFileSync(plain, 'utf8');
    try { if (!worthSealing(plain, folder, content)) continue; } catch { continue; } // unreadable: nothing could use it before either
    // Both files: an older version ran after this one. The newer file is the state to keep.
    if (!existsSync(path) || statSync(plain).mtimeMs > statSync(path).mtimeMs) {
      store.write(path, kind, content);
      if (store.read(path, kind) !== content) throw unavailable(`${path} could not be read back.`);
    }
    rmSync(plain);
    done.push(plain);
  }
  return done;
}

/** A pool that was killed leaves the core's configuration behind, which up to 0.29 held the nodes in plain text. */
function dropCoreConfigs(dataDir: string): void {
  for (const folder of folders(join(dataDir, 'network'))) if (/[\\/]run-[^\\/]+$/.test(folder)) rmSync(join(folder, 'config.yaml'), { force: true });
}

const plainSettings = (files: string[]) => files.filter(file => {
  try { return plaintextSecrets(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))).length > 0; } catch { return false; }
});

export interface Protection { recovered: 'none' | 'finished' | 'taken-back'; sealed: string[]; plaintext: string[]; problem?: string }

/**
 * At every start, before anything uses a stored secret (#113): finish an interrupted key change, make sure that every
 * sealed file can be opened, and seal what is still in plain text. Sealed files without their key stop the start, so
 * that nothing overwrites them. Plain text that cannot be sealed stays where it is and is reported.
 */
export function protectStoredSecrets(config: AppConfig): Protection {
  const store = secretsOf(config);
  const places = secretPlaces(config);
  store.sealedFiles = () => sealedArtifacts(places);
  store.retry();
  const recovered = recoverInterruptedRotation(store);
  for (const { path } of store.sealedFiles()) {
    const id = sealedBy(readFileSync(path, 'utf8'));
    if (!id) throw unavailable(`${path} is damaged. Restore it from a backup, or delete it to give up what it holds.`);
    if (!store.ring().keys[id]) throw unavailable(`${path} is sealed with the key ${id}, which is not in ${store.ringFile}. Restore the key ring, or delete the file to give up what it holds. See docs/secret-store.md.`);
    store.key(id);
  }
  const files = appliedSettingsFiles(config);
  const sealed: string[] = [];
  let problem: string | undefined;
  try {
    for (const file of files) if (sealSettingsFile(store, file)) sealed.push(file);
    sealed.push(...sealPlainFiles(store, places));
  } catch (error) { problem = error instanceof Error ? error.message : String(error); }
  dropCoreConfigs(places.dataDir);
  store.plaintext = [
    ...plainSettings([...(config.configProvenance?.sources ?? []).map(file => resolve(file)), ...files]),
    ...plainArtifacts(places).filter(({ plain, folder }) => existsSync(plain) && safe(() => worthSealing(plain, folder, readFileSync(plain, 'utf8')))).map(({ plain }) => plain)
  ].filter((file, index, all) => all.indexOf(file) === index);
  return { recovered, sealed, plaintext: store.plaintext, ...(problem ? { problem } : {}) };
}

function safe(check: () => boolean): boolean { try { return check(); } catch { return false; } }

/** What the start prints about it: nothing when all is well. */
export function describeProtection({ recovered, sealed, plaintext, problem }: Protection): string[] {
  return [
    ...(recovered === 'none' ? [] : [`Waymark ${recovered === 'finished' ? 'finished' : 'took back'} a key change that was interrupted.`]),
    ...(sealed.length ? [`Waymark sealed the secrets in ${sealed.join(', ')}.`] : []),
    ...(problem ? [`Waymark could not seal stored secrets: ${problem}`] : []),
    ...(plaintext.length ? [`These files hold secrets in plain text: ${plaintext.join(', ')}. See docs/secret-store.md.`] : [])
  ];
}
