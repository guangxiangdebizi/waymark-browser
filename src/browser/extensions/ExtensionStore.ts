import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { currentActor } from '../../audit/Actor.js';
import { ZipReader, ZipRefused } from '../../core/archive/zip.js';
import { atomicRenameSync, atomicWriteFileSync } from '../../core/atomicWrite.js';
import type { AppConfig } from '../../core/options.js';
import { refusal, WaymarkError } from '../../errors.js';
import { CrxRefused, extensionId, isCrx, parseCrx, seededPublicKey } from './crxParser.js';

/**
 * The extensions Waymark keeps for its profiles (#120): one folder per extension, named by its id, under
 * `data/extensions`. A profile lists the ids it loads (`extensions` in its settings). The id never changes for the same
 * extension: a CRX keeps its own key; a ZIP without `key` in its manifest gets one made from its name, written into
 * the manifest, so it is the same here, after a reinstall and on another machine. Installing checks the whole
 * package first and swaps the folder in only when it is complete; a refusal leaves nothing behind.
 */
export const EXTENSIONS_FOLDER = 'extensions';
export const EXTENSION_LIMITS = { bytes: 200 * 1024 * 1024, entries: 20_000 };

export interface InstalledExtension { id: string; name: string; version: string; manifestVersion: number; installedAt: string }
export interface InstallResult extends InstalledExtension { replaced?: string; keyFrom: 'crx' | 'manifest' | 'name' }

type Config = Pick<AppConfig, 'settingsFile'> & { extensions?: { agentInstall?: boolean } };
export const extensionsRoot = (config: Pick<AppConfig, 'settingsFile'>): string => join(dirname(resolve(config.settingsFile)), EXTENSIONS_FOLDER);
const ID = /^[a-p]{32}$/;
const refuse = (message: string, reason = 'extension-refused') => refusal(reason, `${message} Nothing was installed.`);

/** Agents install and remove extensions only where the person allowed it (`extensions.agentInstall`). */
export function assertMayChangeExtensions(config: Config): void {
  if (currentActor()?.agent === 'human' || config.extensions?.agentInstall === true) return;
  throw new WaymarkError('ACTION_DENIED', 'Only a person installs, removes or assigns extensions here: an extension sees every page of its profile. Ask the person to do it in the console (Accounts & proxies) or with waymark profiles, or to allow agents with "extensions": {"agentInstall": true} in the settings file.', { reason: 'extension-agent' });
}

function readManifest(text: string): Record<string, unknown> {
  try { return JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>; } catch { throw refuse('manifest.json is not JSON.'); }
}

/** `__MSG_name__` from the default locale's messages.json, as Chrome shows it. */
function shownName(manifest: Record<string, unknown>, file: (path: string) => Buffer | undefined): string {
  const raw = String(manifest.name ?? '').trim();
  const message = /^__MSG_(\w+)__$/.exec(raw)?.[1];
  if (!message) return raw;
  const locale = typeof manifest.default_locale === 'string' ? manifest.default_locale : 'en';
  try {
    const messages = JSON.parse((file(`_locales/${locale}/messages.json`) ?? Buffer.from('{}')).toString('utf8').replace(/^\uFEFF/, '')) as Record<string, { message?: string }>;
    const found = Object.entries(messages).find(([key]) => key.toLowerCase() === message.toLowerCase())?.[1]?.message;
    return found?.trim() || raw;
  } catch { return raw; }
}

interface Unpacked { files: Map<string, Buffer>; prefix: string }

/** Every file of the ZIP, checked; a package with one top folder holding manifest.json is read from inside it. */
function unpack(zipFile: string, limits: typeof EXTENSION_LIMITS): Unpacked {
  let zip: ZipReader;
  try { zip = new ZipReader(zipFile, { entries: limits.entries, bytes: limits.bytes, ratio: 1000 }); }
  catch (error) { throw refuse(error instanceof ZipRefused ? error.message : 'The package is not a ZIP or CRX file.'); }
  try {
    const files = new Map<string, Buffer>();
    for (const entry of zip.entries) if (!entry.directory) files.set(entry.name, zip.data(entry));
    if (files.has('manifest.json')) return { files, prefix: '' };
    const tops = new Set([...files.keys()].map(name => name.split('/')[0]));
    const [top] = tops;
    if (tops.size === 1 && files.has(`${top}/manifest.json`)) return { files, prefix: `${top}/` };
    throw refuse('The package has no manifest.json.');
  } catch (error) { throw error instanceof ZipRefused ? refuse(error.message) : error; } finally { zip.close(); }
}

export class ExtensionStore {
  readonly root: string;
  constructor(private readonly config: Config, private readonly limits = EXTENSION_LIMITS) { this.root = extensionsRoot(config); }

  dirOf(id: string): string { if (!ID.test(id)) throw refuse(`${JSON.stringify(id)} is not an extension id.`); return join(this.root, id); }

  get(id: string): InstalledExtension | undefined {
    if (!ID.test(id)) return undefined;
    const file = join(this.root, id, 'manifest.json');
    if (!existsSync(file)) return undefined;
    const manifest = readManifest(readFileSync(file, 'utf8')), info = (() => { try { return JSON.parse(readFileSync(join(this.root, id, '.waymark.json'), 'utf8')) as { name?: string; installedAt?: string }; } catch { return {}; } })();
    return { id, name: info.name ?? String(manifest.name ?? id), version: String(manifest.version ?? ''), manifestVersion: Number(manifest.manifest_version ?? 0), installedAt: info.installedAt ?? statSync(file).mtime.toISOString() };
  }

  list(): InstalledExtension[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).filter(name => ID.test(name)).flatMap(id => this.get(id) ?? []);
  }

  install(file: string, { keySeed }: { keySeed?: string } = {}): InstallResult {
    assertMayChangeExtensions(this.config);
    let bytes: Buffer;
    try { if (statSync(file).size > this.limits.bytes) throw refuse(`The package is larger than ${this.limits.bytes} bytes.`); bytes = readFileSync(file); }
    catch (error) { throw error instanceof WaymarkError ? error : refuse(`${file} cannot be read.`); }
    let key: Buffer | undefined, zipFile = file, scratch: string | undefined;
    if (isCrx(bytes)) {
      let crx;
      try { crx = parseCrx(bytes); } catch (error) { throw refuse(error instanceof CrxRefused ? error.message : 'The CRX package does not read.'); }
      key = crx.publicKey;
      scratch = join(tmpdir(), `wm-ext-${randomBytes(6).toString('hex')}.zip`);
      writeFileSync(scratch, crx.zip);
      zipFile = scratch;
    }
    try { return this.place(unpack(zipFile, this.limits), key, keySeed); } finally { if (scratch) rmSync(scratch, { force: true }); }
  }

  private place({ files, prefix }: Unpacked, crxKey: Buffer | undefined, keySeed: string | undefined): InstallResult {
    const file = (path: string) => files.get(prefix + path);
    const manifest = readManifest(file('manifest.json')!.toString('utf8'));
    if (![2, 3].includes(Number(manifest.manifest_version))) throw refuse('manifest_version is not 2 or 3.');
    const name = shownName(manifest, file);
    if (!name) throw refuse('The manifest has no name.');
    let keyFrom: InstallResult['keyFrom'], key: Buffer;
    if (crxKey) { key = crxKey; keyFrom = 'crx'; }
    else if (typeof manifest.key === 'string') {
      key = Buffer.from(manifest.key.replace(/-----[^-]+-----|\s/g, ''), 'base64');
      if (key.length < 64) throw refuse('The manifest key is not a public key.');
      keyFrom = 'manifest';
    } else { key = seededPublicKey(keySeed?.trim() || name); keyFrom = 'name'; }
    const id = extensionId(key);
    if (!ID.test(id)) throw refuse('The extension id does not come out as 32 letters a-p.');
    manifest.key = key.toString('base64');
    const staging = join(this.root, `.staging-${randomBytes(6).toString('hex')}`), target = join(this.root, id), installedAt = new Date().toISOString();
    try {
      for (const [path, data] of files) {
        if (!path.startsWith(prefix)) continue;
        const inner = path.slice(prefix.length);
        mkdirSync(dirname(join(staging, inner)), { recursive: true });
        writeFileSync(join(staging, inner), inner === 'manifest.json' ? Buffer.from(JSON.stringify(manifest, null, 2)) : data);
      }
      atomicWriteFileSync(join(staging, '.waymark.json'), JSON.stringify({ name, installedAt }));
      const replaced = this.get(id)?.version;
      const old = `${target}.old-${randomBytes(4).toString('hex')}`;
      if (existsSync(target)) atomicRenameSync(target, old);
      try { atomicRenameSync(staging, target); } catch (error) { if (existsSync(old)) atomicRenameSync(old, target); throw error; }
      rmSync(old, { recursive: true, force: true });
      return { id, name, version: String(manifest.version ?? ''), manifestVersion: Number(manifest.manifest_version), installedAt, keyFrom, ...(replaced !== undefined ? { replaced } : {}) };
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }

  remove(id: string): boolean {
    assertMayChangeExtensions(this.config);
    const dir = this.dirOf(id);
    if (!existsSync(dir)) return false;
    rmSync(dir, { recursive: true, force: true });
    return true;
  }
}

/** Extensions given to a profile: a person's choice, and each one installed (#120). */
export function checkAssignable(config: Config, ids: string[]): void {
  assertMayChangeExtensions(config);
  const store = new ExtensionStore(config), missing = ids.filter(id => !store.get(id));
  if (missing.length) throw refusal('extension-missing', `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not installed. Install it first (waymark profiles --install-extension FILE); waymark profiles --extensions lists what is. Nothing was changed.`);
}
