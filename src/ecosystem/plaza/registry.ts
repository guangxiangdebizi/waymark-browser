import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { FileMemo } from '../../core/fileMemo.js';
import { checkFormValues } from '../../core/plaza/uiSlots.js';
import { compareVersions, diffManifests, hasCode, packageHash, parseManifest, requiredPermissions, type ManifestDiff, type PackageManifest } from '../../core/plaza/manifest.js';
import { WaymarkError } from '../../errors.js';
import { MANIFEST_FILE, type PlazaPackage } from './sources.js';

/**
 * The local plaza registry (#125): what is installed, from where, with which grants, the hash it is pinned to, and the
 * version before it for rollback. Installed packages are copied, so a source that changes later changes nothing here
 * until a person updates. Only a person installs, updates, trusts, rolls back or removes; an agent can search and
 * propose, and its proposal waits.
 */

export interface Actor { person: boolean; label: string }
export interface InstalledEntry {
  id: string; kind: PackageManifest['kind']; version: string; hash: string;
  source: PlazaPackage['source'];
  granted: string[];
  /** For a package with code: the hash a person trusted. Any other bytes are refused until trusted again. */
  trustedHash?: string;
  installedAt: string; by: string;
  /** The folder of its copy under packages/<id>/. */
  copy: string;
  /** Answers to the package's settings cards (#122), checked against their fields. */
  settings?: Record<string, string | number | boolean>;
  previous?: Omit<InstalledEntry, 'previous'>;
}
export interface InstallRequest {
  id: string; packageId: string; version: string; hash: string; permissions: string[]; code: boolean; dataEgress?: string;
  /** What people call it, and `recipe` where it is one: those are decided on the page of automations. */
  name?: string; recipe?: true;
  requestedBy: string; at: string; status: 'pending' | 'approved' | 'declined'; decidedBy?: string; reason?: string;
}
interface RegistryFile { format: 1; installed: Record<string, InstalledEntry>; requests: InstallRequest[] }

/**
 * Whether what ships with Waymark takes the place of what is installed: it came from there too, and is newer than any
 * version a person has chosen here. To go back to an older one is a choice, and it holds until the next release (#329).
 * What came from anywhere else stays in force, whatever its number: the number says nothing about ours.
 */
export const behind = ({ source, version, previous }: InstalledEntry, shipped: string): boolean =>
  source.kind === 'builtin' && [version, previous?.version ?? '0.0.0'].every(own => compareVersions(shipped, own) > 0);

const strip = ({ previous: _previous, ...entry }: InstalledEntry): Omit<InstalledEntry, 'previous'> => entry;
const PERSON_ONLY = 'Only a person can do this, in the Waymark console. An agent can search the plaza and propose an install.';

export class PlazaRegistry {
  private readonly file: string;
  private readonly store: string;
  private readonly known = new FileMemo<RegistryFile>();
  private readonly copies = new FileMemo<PlazaPackage>();

  constructor(readonly root: string, private readonly available: () => PlazaPackage[], private readonly audit?: { record(event: Record<string, unknown>): unknown }) {
    this.file = join(root, 'registry.json');
    this.store = join(root, 'packages');
  }

  /** As it is on the disk, to be changed and written. */
  private read(): RegistryFile {
    if (!existsSync(this.file)) return { format: 1, installed: {}, requests: [] };
    const data = JSON.parse(readFileSync(this.file, 'utf8')) as RegistryFile;
    return { format: 1, installed: data.installed ?? {}, requests: data.requests ?? [] };
  }
  /** For looking only: it is the same object until the file changes. */
  private get state(): Readonly<RegistryFile> { return this.known.get(this.file, goesBy => { goesBy(this.file); return this.read(); }); }
  /** Called after every change, so what depends on installed packages (site-pack sign-in probes) follows it. */
  onChange?: () => void;
  /** Called when a person did not want what was proposed, so that whoever put it on offer takes it back. */
  onDeclined?: (packageId: string) => void;
  /** Hear of every proposal that waits no longer. `replaced`: nobody decided about it, a newer one took its place. */
  readonly decisions = new Set<(request: InstallRequest, replaced?: true) => void>();
  private write(data: RegistryFile): void {
    mkdirSync(this.root, { recursive: true });
    atomicWriteFileSync(this.file, JSON.stringify(data, null, 2) + '\n');
    this.onChange?.();
  }
  private record(action: string, detail: Record<string, unknown>, status = 'info'): void { this.audit?.record({ action: `plaza.${action}`, status, detail }); }

  installed(): InstalledEntry[] { return Object.values(this.state.installed); }
  entry(id: string): InstalledEntry | undefined { return this.state.installed[id]; }
  requests(): InstallRequest[] { return this.state.requests; }
  find(id: string): PlazaPackage | undefined { return this.available().find(item => item.manifest.id === id); }

  /** What is installed and nobody offers any more. Its schedules go on with the copy that is here, so it stays in sight (#353). */
  private leftovers(offered: PlazaPackage[]): PlazaPackage[] {
    const there = new Set(offered.map(({ manifest }) => manifest.id));
    return this.installed().filter(({ id }) => !there.has(id)).flatMap(entry => { try { return [this.look(entry.id, entry)]; } catch { return []; } });
  }

  /** Every package on offer with what is installed of it, and what is only installed, filtered by words in its id, name or description. `offered`: what the sources have, for whoever has just asked them. */
  search(query = '', offered = this.available()): Array<{ manifest: PackageManifest; hash: string; source: PlazaPackage['source']; permissions: string[]; installed?: { version: string; hash: string }; update: boolean }> {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean), { installed } = this.state;
    return [...offered, ...this.leftovers(offered)].filter(item => words.every(word => `${item.manifest.id} ${item.manifest.name ?? ''} ${item.manifest.description} ${item.manifest.kind}`.toLowerCase().includes(word))).map(item => {
      const have = installed[item.manifest.id];
      return {
        manifest: item.manifest, hash: item.hash, source: item.source, permissions: requiredPermissions(item.manifest),
        ...(have ? { installed: { version: have.version, hash: have.hash } } : {}),
        update: Boolean(have && have.hash !== item.hash && compareVersions(item.manifest.version, have.version) >= 0)
      };
    });
  }

  /** An agent's proposal. It installs nothing; it waits for a person (approve or decline). */
  propose(packageId: string, by: Actor): InstallRequest {
    const item = this.require(packageId), data = this.read(), waiting = data.requests.filter(request => request.status === 'pending' && request.packageId === packageId);
    const open = waiting.find(({ hash }) => hash === item.hash), before = waiting.filter(request => request !== open);
    // Only what is on offer now can be allowed, so an earlier proposal of the same package would wait for ever.
    for (const request of before) Object.assign(request, { status: 'declined', decidedBy: by.label, reason: 'a newer proposal took its place' });
    const told = () => { for (const old of before) for (const notify of this.decisions) notify(old, true); };
    if (open) { if (before.length) this.write(data); told(); return open; }
    const request: InstallRequest = {
      id: randomUUID(), packageId, version: item.manifest.version, hash: item.hash, permissions: requiredPermissions(item.manifest), code: hasCode(item.manifest),
      ...(item.manifest.capability ? { dataEgress: item.manifest.capability.dataEgress } : {}), ...(item.manifest.name ? { name: item.manifest.name } : {}), ...(item.manifest.automation?.recipe ? { recipe: true as const } : {}),
      requestedBy: by.label, at: new Date().toISOString(), status: 'pending'
    };
    data.requests = [...data.requests.filter(other => other.status === 'pending' || Date.parse(other.at) > Date.now() - 30 * 86_400_000), request];
    this.write(data);
    this.record('proposed', { id: packageId, version: request.version, by: by.label });
    told();
    return request;
  }

  /** A person grants what the proposal asked for, as it was when proposed; a package that changed since needs a new one. */
  approve(requestId: string, by: Actor): InstalledEntry {
    this.person(by);
    const request = this.state.requests.find(item => item.id === requestId);
    if (!request || request.status !== 'pending') throw new WaymarkError('USAGE', `No pending install request ${requestId}. Nothing was installed.`, { reason: 'NO_SUCH_REQUEST' });
    const item = this.require(request.packageId);
    if (item.hash !== request.hash) throw new WaymarkError('ACTION_DENIED', `${request.packageId} changed after it was proposed. Nothing was installed; propose it again to review the new version.`, { reason: 'PACKAGE_CHANGED' });
    const entry = this.install(request.packageId, { grant: request.permissions, trust: request.code ? request.hash : undefined }, by);
    this.decide(requestId, 'approved', by);
    return entry;
  }

  decline(requestId: string, by: Actor, reason?: string): InstallRequest {
    this.person(by);
    const request = this.decide(requestId, 'declined', by, reason);
    if (!this.requests().some(other => other.status === 'pending' && other.packageId === request.packageId)) this.onDeclined?.(request.packageId);
    return request;
  }

  /**
   * Installs a package, or updates one that is installed (the installed version becomes `previous`). The grant must
   * cover every permission the package needs; code needs its exact hash trusted.
   */
  install(packageId: string, opts: { grant: string[]; trust?: string }, by: Actor): InstalledEntry {
    this.person(by);
    const item = this.require(packageId), needed = requiredPermissions(item.manifest);
    const missing = needed.filter(permission => !opts.grant.includes(permission));
    if (missing.length) throw new WaymarkError('ACTION_DENIED', `${packageId} needs ${missing.join(', ')}, which was not granted. Nothing was installed.`, { reason: 'PERMISSION_NOT_GRANTED', missing });
    if (hasCode(item.manifest) && opts.trust !== item.hash) throw new WaymarkError('ACTION_DENIED', `${packageId} runs code. Review it, then trust its hash ${item.hash}. Nothing was installed.`, { reason: 'CODE_NOT_TRUSTED', sha256: item.hash });
    this.copy(item);
    const data = this.read(), current = data.installed[packageId];
    const entry: InstalledEntry = {
      id: packageId, kind: item.manifest.kind, version: item.manifest.version, hash: item.hash, source: item.source, granted: needed,
      ...(hasCode(item.manifest) ? { trustedHash: item.hash } : {}), installedAt: new Date().toISOString(), by: by.label, copy: item.hash.slice(0, 16)
    };
    const previous = current && current.hash !== item.hash ? strip(current) : current?.previous;
    if (previous) entry.previous = previous;
    data.installed[packageId] = entry;
    this.write(data);
    this.record(current ? 'updated' : 'installed', { id: packageId, version: entry.version, from: current?.version, grant: needed, by: by.label });
    return entry;
  }

  /** What an update would change, against the installed copy: fields, permissions and files. */
  diff(packageId: string): ManifestDiff & { hash: { from: string; to: string } } {
    const current = this.entry(packageId);
    if (!current) throw new WaymarkError('USAGE', `${packageId} is not installed.`, { reason: 'NOT_INSTALLED' });
    const next = this.require(packageId), installed = this.readCopy(current);
    const hashOf = (files: Record<string, Buffer>) => Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, packageHash(installed.manifest, { [name]: bytes })]));
    return { ...diffManifests(installed.manifest, next.manifest, hashOf(installed.files), hashOf(next.files)), hash: { from: current.hash, to: next.hash } };
  }

  /** Back to the version before the last install or update, with the grants and trust it had. */
  rollback(packageId: string, by: Actor): InstalledEntry {
    this.person(by);
    const data = this.read(), current = data.installed[packageId];
    if (!current?.previous) throw new WaymarkError('USAGE', `${packageId} has no earlier version to go back to. Nothing changed.`, { reason: 'NO_PREVIOUS' });
    const back: InstalledEntry = { ...current.previous, ...(current.settings ? { settings: current.settings } : {}), installedAt: new Date().toISOString(), by: by.label, previous: strip(current) };
    data.installed[packageId] = back;
    this.write(data);
    this.record('rolled_back', { id: packageId, from: current.version, to: back.version, by: by.label });
    return back;
  }

  /** Trusts the installed bytes as they are now: after a person reviewed a change that loading refused. */
  trust(packageId: string, hash: string, by: Actor): InstalledEntry {
    this.person(by);
    const data = this.read(), current = data.installed[packageId];
    if (!current) throw new WaymarkError('USAGE', `${packageId} is not installed.`, { reason: 'NOT_INSTALLED' });
    const actual = this.readCopy(current, false).hash;
    if (actual !== hash) throw new WaymarkError('ACTION_DENIED', `The installed files of ${packageId} have hash ${actual}, not ${hash}. Nothing was trusted.`, { reason: 'HASH_MISMATCH', sha256: actual });
    data.installed[packageId] = { ...current, hash, trustedHash: hash };
    this.write(data);
    this.record('trusted', { id: packageId, sha256: hash, by: by.label });
    return data.installed[packageId];
  }

  /** Saves a person's answers to one of the package's settings cards. */
  saveSettings(packageId: string, cardId: string, values: Record<string, unknown>, by: Actor): InstalledEntry {
    this.person(by);
    const data = this.read(), current = data.installed[packageId];
    if (!current) throw new WaymarkError('USAGE', `${packageId} is not installed.`, { reason: 'NOT_INSTALLED' });
    const card = this.readCopy(current).manifest.ui?.find(item => item.id === cardId && item.kind === 'form');
    if (!card) throw new WaymarkError('USAGE', `${packageId} has no settings card ${cardId}. Nothing was saved.`, { reason: 'NO_SUCH_CARD' });
    data.installed[packageId] = { ...current, settings: { ...current.settings, ...checkFormValues(card, values) } };
    this.write(data);
    this.record('settings', { id: packageId, card: cardId, by: by.label });
    return data.installed[packageId];
  }

  remove(packageId: string, by: Actor): boolean {
    this.person(by);
    const data = this.read();
    if (!data.installed[packageId]) return false;
    delete data.installed[packageId];
    this.write(data);
    rmSync(join(this.store, packageId), { recursive: true, force: true });
    this.record('removed', { id: packageId, by: by.label });
    return true;
  }

  /**
   * The installed package, read from its copy. A package with code whose bytes are not the trusted hash, or any package
   * whose copy no longer matches what was installed, is refused with the reason and the next step.
   */
  load(packageId: string): PlazaPackage & { entry: InstalledEntry } {
    const entry = this.needed(packageId);
    return { ...this.readCopy(entry), entry };
  }

  /**
   * The same for whoever only looks: a list, a name, the data of a site pack. The copy is read and compared once, and
   * again when it changes. What runs is read by `load`, each time.
   */
  look(packageId: string, entry = this.needed(packageId)): PlazaPackage & { entry: InstalledEntry } {
    const { hash, trustedHash, copy, source } = entry;
    return { ...this.copies.get([packageId, copy, hash, trustedHash, source.own].join(' '), goesBy => this.readCopy(entry, true, goesBy)), entry };
  }

  /** Where the files of an installed version lie. */
  folderOf(packageId: string, hash: string): string { return join(this.store, packageId, hash.slice(0, 16)); }

  private needed(packageId: string): InstalledEntry {
    const entry = this.entry(packageId);
    if (!entry) throw new WaymarkError('USAGE', `${packageId} is not installed. Install it from the plaza first.`, { reason: 'NOT_INSTALLED' });
    return entry;
  }

  private readCopy(entry: Pick<InstalledEntry, 'id' | 'hash' | 'trustedHash' | 'source' | 'copy'>, check = true, goesBy = (path: string) => path): PlazaPackage {
    const folder = join(this.store, entry.id, entry.copy);
    const manifestPath = goesBy(join(folder, MANIFEST_FILE));
    if (!existsSync(manifestPath)) throw new WaymarkError('USAGE', `The installed copy of ${entry.id} is missing (${folder}). Install it again.`, { reason: 'COPY_MISSING' });
    const manifest = parseManifest(JSON.parse(readFileSync(manifestPath, 'utf8')), manifestPath, { own: entry.source.own });
    const files = Object.fromEntries(manifest.files.map(name => [name, readFileSync(goesBy(join(folder, name)))]));
    const hash = packageHash(manifest, files), item: PlazaPackage = { manifest, files, hash, source: entry.source };
    if (!check) return item;
    if (hasCode(manifest) && hash !== entry.trustedHash) {
      this.record('blocked', { id: entry.id, expected: entry.trustedHash, found: hash }, 'warning');
      throw new WaymarkError('ACTION_DENIED', `The code of ${entry.id} changed after it was trusted (hash ${hash}, trusted ${entry.trustedHash}). It was not run. Review it and trust it again in the plaza, or roll back.`, { reason: 'CODE_NOT_TRUSTED', sha256: hash });
    }
    if (hash !== entry.hash) throw new WaymarkError('ACTION_DENIED', `The installed copy of ${entry.id} changed on disk. It was not used. Install it again.`, { reason: 'COPY_CHANGED', sha256: hash });
    return item;
  }

  private copy(item: PlazaPackage): void {
    const { manifest: { id }, hash } = item, folder = this.folderOf(id, hash);
    // Only a copy that is whole is left alone: who installs a damaged one again was told to.
    try { if (this.readCopy({ id, hash, trustedHash: hash, source: item.source, copy: basename(folder) }, false).hash === hash) return; } catch { /* missing, or cut off */ }
    for (const [name, bytes] of Object.entries(item.files)) {
      mkdirSync(dirname(join(folder, name)), { recursive: true });
      writeFileSync(join(folder, name), bytes);
    }
    mkdirSync(folder, { recursive: true });
    // The manifest goes last: a copy without it is unfinished and is written again.
    atomicWriteFileSync(join(folder, MANIFEST_FILE), JSON.stringify(item.manifest, null, 2) + '\n');
  }

  private decide(requestId: string, status: 'approved' | 'declined', by: Actor, reason?: string): InstallRequest {
    const data = this.read(), request = data.requests.find(item => item.id === requestId);
    if (!request || request.status !== 'pending') throw new WaymarkError('USAGE', `No pending install request ${requestId}.`, { reason: 'NO_SUCH_REQUEST' });
    Object.assign(request, { status, decidedBy: by.label, ...(reason ? { reason } : {}) });
    this.write(data);
    this.record(status, { id: request.packageId, request: requestId, by: by.label });
    for (const notify of this.decisions) notify(request);
    return request;
  }

  private require(packageId: string): PlazaPackage {
    const item = this.find(packageId);
    if (!item) throw new WaymarkError('USAGE', `No package ${packageId} in the plaza. Search for it by name or word.`, { reason: 'UNKNOWN_PACKAGE' });
    return item;
  }

  private person(by: Actor): void {
    if (!by.person) throw new WaymarkError('ACTION_DENIED', PERSON_ONLY, { reason: 'PERSON_REQUIRED' });
  }
}
