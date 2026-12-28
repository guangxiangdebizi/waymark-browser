import type { SyncStorage } from '../core/syncPorts.js';
import type { Claim, Computer, Space, VersionMark } from './claims.js';
import { ContentStore, PIECE_BYTES } from './content.js';
import { openObject, recordId, sealObject } from './keys.js';
import { parseVersion, versionFolder, versionName } from './layout.js';

/** One file of a profile in a version: small ones inside the list, larger ones as pieces. */
export interface TreeFile { path: string; size: number; data?: string; pieces?: string[] }
export interface Tree { v: 1; files: TreeFile[] }

/**
 * One version of a profile (#123). It is written once and never changed. `parents` are the versions it was made from:
 * one for ordinary use, all of them when a person chose between several, none for the first. `ancestors` repeats the
 * last ones further back, so a version whose parent has not arrived still tells what it comes from.
 */
export interface VersionRecord {
  v: 1; profile: string; gen: number; parents: string[]; ancestors: string[]; computer: Computer; at: string;
  /** `aside`: put away by a person, kept to go back to; never what other computers take. */
  why: 'closed' | 'sent' | 'chosen' | 'aside';
  browser?: { engine: string; version?: string };
  /** What sites see: the profile's own device, or the computer it runs on. */
  shows: 'persona' | 'host';
  /** Settings that name something of that computer, such as a proxy on it, and stayed there. */
  here?: string[];
  tree: string[]; content: string; files: number; bytes: number; sent: number;
}
export interface Version extends VersionRecord { id: string; space: Space }

export const MAX_ANCESTORS = 64;
const RECORD_BYTES = 1024 * 1024, TREE_BYTES = 512 * 1024 * 1024;

export interface Picture {
  versions: Version[];
  /** Those that no other one comes from. More than one: somebody has to choose. */
  tips: Version[];
  /** Files of versions that are here but do not open: still on their way, or damaged. */
  unread: Array<{ file: string; gen: number }>;
  /** Files a provider made of two of the same name. */
  copies: string[];
  /** Versions another computer speaks of that have not arrived. */
  expected: Array<VersionMark & { computer: string }>;
}

export const lineage = (version: Pick<VersionRecord, 'parents' | 'ancestors'>): string[] => [...new Set([...version.parents, ...version.ancestors])].slice(0, MAX_ANCESTORS);

/** Reads the versions of a profile. Records never change, so each is read once per process. */
export class VersionList {
  private readonly known = new Map<string, Version>();
  constructor(private readonly storage: SyncStorage) {}

  async look(spaces: readonly Space[], claims: readonly Claim[] = []): Promise<Picture> {
    const byId = new Map<string, Version>(), unread: Picture['unread'] = [], copies: string[] = [];
    for (const space of spaces) {
      const files = (await this.storage.list(versionFolder(space.tag))).flatMap(file => parseVersion(file) ?? []);
      // The file with the exact name first: a copy counts only for what that one lacks.
      for (const named of files.sort((a, b) => Number(b.exact) - Number(a.exact))) {
        if (!named.exact) copies.push(named.file);
        if (named.id && byId.has(named.id)) continue;
        const version = await this.read(space, named.file, named.id);
        if (version) byId.set(version.id, version); else unread.push({ file: named.file, gen: named.gen });
      }
    }
    const versions = [...byId.values()].sort((a, b) => b.gen - a.gen || (a.id < b.id ? -1 : 1));
    return { versions, tips: tipsOf(versions), unread: unread.filter(({ file }) => { const { id } = parseVersion(file)!; return !id || !byId.has(id); }), copies, expected: awaited(versions, claims) };
  }

  /** The last version that can be read, to say what a profile in a storage is. */
  async newest(space: Space): Promise<Version | undefined> {
    const files = (await this.storage.list(versionFolder(space.tag))).flatMap(file => parseVersion(file) ?? []).sort((a, b) => b.gen - a.gen);
    for (const { file, id } of files.slice(0, 20)) { const version = await this.read(space, file, id); if (version) return version; }
    return undefined;
  }

  private async read(space: Space, file: string, id: string | undefined): Promise<Version | undefined> {
    const key = `${versionFolder(space.tag)}/${file}`, known = this.known.get(key);
    if (known) return known;
    const found = await this.storage.read(key), text = found && (await openObject(space.keys, `version ${space.tag}`, found.data, RECORD_BYTES))?.toString('utf8');
    if (!text) return undefined;
    const actual = recordId(space.keys, text);
    if (id && id !== actual) return undefined;
    const version: Version = { ...JSON.parse(text) as VersionRecord, id: actual, space };
    if (version.v !== 1) throw new Error(`A version of ${version.profile} has format ${JSON.stringify(version.v)}, which this Waymark does not read. Update Waymark here.`);
    this.known.set(key, version);
    return version;
  }

  /**
   * Adds a version. Where the storage lets one writer in, its number is the name, and false says that another computer
   * has taken that number; `apart` writes it all the same, as a second version beside the other.
   */
  async add(space: Space, record: VersionRecord, apart = false): Promise<Version | false> {
    const text = JSON.stringify(record), id = recordId(space.keys, text), single = space.keys.protocol === 'swap' && !apart && record.why !== 'aside';
    const key = `${versionFolder(space.tag)}/${single ? versionName(record.gen) : versionName(record.gen, record.computer.id, id)}`;
    if (!await this.storage.create(key, await sealObject(space.keys, `version ${space.tag}`, Buffer.from(text)))) return false;
    const version = { ...record, id, space };
    this.known.set(key, version);
    return version;
  }

  async drop(version: Version): Promise<void> {
    for (const [key, known] of this.known) if (known.id === version.id) { await this.storage.remove(key); this.known.delete(key); }
  }
}

export function tipsOf(versions: readonly Version[]): Version[] {
  const open = versions.filter(version => version.why !== 'aside'), older = new Set(open.flatMap(lineage));
  return open.filter(version => !older.has(version.id));
}

/** Another computer's claim names a version that is not here: it will come, unless it is so old that it was cleared away. */
function awaited(versions: readonly Version[], claims: readonly Claim[]): Picture['expected'] {
  const known = new Set(versions.flatMap(version => [version.id, ...lineage(version)])), newest = versions[0]?.gen ?? 0;
  return claims.flatMap(({ version, computer }) => version && !known.has(version.id) && version.gen > newest - MAX_ANCESTORS ? [{ ...version, computer: computer.name }] : []);
}

/** How this computer's own state stands to the versions in the storage. */
export type Standing =
  | { kind: 'empty' | 'same' | 'behind' | 'arriving' }
  /** `behind`: the storage lost what this computer has, for example because an old copy of the folder was put back. */
  | { kind: 'newer' | 'foreign' | 'apart'; tip: Version }
  | { kind: 'several'; tips: Version[] };

export function standing(picture: Picture, base: (VersionMark & { ancestors: string[] }) | undefined): Standing {
  const { tips } = picture;
  if (picture.unread.some(({ gen }) => gen >= Math.max(base?.gen ?? 0, tips[0]?.gen ?? 0)) || picture.expected.some(({ id }) => id !== base?.id && !base?.ancestors.includes(id))) return { kind: 'arriving' };
  if (!tips.length) return { kind: base ? 'behind' : 'empty' };
  // What this computer has passed already does not count as another version.
  const others = base ? tips.filter(tip => tip.id === base.id || !base.ancestors.includes(tip.id)) : tips;
  if (!others.length) return { kind: 'behind' };
  if (others.length > 1) return { kind: 'several', tips: others };
  const [tip] = others;
  if (!base) return { kind: 'foreign', tip };
  if (tip.id === base.id) return { kind: 'same' };
  return { kind: comesFrom(picture.versions, tip, base.id) ? 'newer' : 'apart', tip };
}

function comesFrom(versions: readonly Version[], tip: Version, id: string): boolean {
  const seen = new Set<string>(), open = lineage(tip);
  while (open.length) {
    const next = open.pop()!;
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    const version = versions.find(item => item.id === next);
    if (version) open.push(...lineage(version));
  }
  return false;
}

/** The list of files of a version; undefined while part of it has not arrived. */
export async function treeOf(version: Version, storage: SyncStorage, content = new ContentStore(version.space, storage)): Promise<Tree | undefined> {
  const pieces: Buffer[] = [];
  for (const id of version.tree) { const piece = await content.get(id); if (!piece) return undefined; pieces.push(piece); }
  const text = Buffer.concat(pieces);
  if (text.length > TREE_BYTES) throw new Error('The list of files of this version is too long.');
  const tree = JSON.parse(text.toString('utf8')) as Tree;
  return tree.v === 1 ? tree : undefined;
}

export async function putTree(tree: Tree, content: ContentStore): Promise<string[]> {
  const text = Buffer.from(JSON.stringify(tree)), ids: string[] = [];
  for (let at = 0; at < text.length; at += PIECE_BYTES) ids.push(await content.put(text.subarray(at, at + PIECE_BYTES)));
  return ids;
}
export const piecesOf = (version: Version, tree: Tree): string[] => [...version.tree, ...tree.files.flatMap(file => file.pieces ?? [])];
