import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { sha256 } from './canonical.js';
import { createOnce } from './claims.js';
import { isRunInput } from './sealedSet.js';

/**
 * One read of a run directory (review r6 §2.4: verify-ledger and the summary must consume the same bytes). A snapshot
 * holds every input file of the run as bytes, read once; the verifier of the ledger checks the snapshot and hands the
 * summary a VerifiedDataset built from it; nothing reads the live directory a second time, so a row appended between
 * the check and the tables cannot reach the tables. A snapshot can be published as an immutable copy
 * (published/<root sha256>/) and re-read from there, re-hashing every file against its index.
 */

export interface Snapshot { source: string; files: Map<string, Buffer> }
export interface SnapshotFile { path: string; bytes: number; sha256: string; rows: number }

function walk(dir: string, keep: (rel: string) => boolean, root = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name), rel = relative(root, path).replace(/\\/g, '/');
    if (name.endsWith('.tmp')) return [];
    return statSync(path).isDirectory() ? walk(path, keep, root) : keep(rel) ? [rel] : [];
  });
}

/** The paths a run's dataset is made of (relative, forward slashes): the one sealed set (sealedSet.ts). */
export function runInputPaths(runDir: string): string[] {
  return walk(runDir, isRunInput).sort();
}

export function readSnapshot(runDir: string): Snapshot {
  return { source: runDir, files: new Map(runInputPaths(runDir).map(rel => [rel, readFileSync(join(runDir, rel))])) };
}

export function snapshotFiles(snap: Snapshot): SnapshotFile[] {
  return [...snap.files.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha256(bytes), rows: path.endsWith('.jsonl') ? bytes.toString('utf8').split('\n').filter(Boolean).length : 0 }));
}

/** Digest of the whole snapshot: over the sorted (path, bytes, sha256) list, not including itself. */
export const rootOf = (files: SnapshotFile[]) => sha256(files.map(f => `${f.path}\0${f.bytes}\0${f.sha256}`).join('\n'));

/** Copies a snapshot under <run>/published/<root>/ (each file created once) with an index; returns the directory. */
export function publishSnapshot(runDir: string, snap: Snapshot): { dir: string; root_sha256: string } {
  const files = snapshotFiles(snap), root = rootOf(files), dir = join(runDir, 'published', root);
  for (const [rel, bytes] of snap.files) {
    const target = join(dir, 'files', rel);
    if (existsSync(target)) { if (sha256(readFileSync(target)) !== sha256(bytes)) throw new Error(`published/${root}/files/${rel} differs from the snapshot`); continue; }
    mkdirSync(dirname(target), { recursive: true });
    createOnce(target, bytes);
  }
  const index = JSON.stringify({ schema: 'wm-ablation-published/1', root_sha256: root, source: relative(dir, runDir).replace(/\\/g, '/'), files }, null, 2) + '\n';
  if (!existsSync(join(dir, 'index.json'))) createOnce(join(dir, 'index.json'), index);
  return { dir, root_sha256: root };
}

/**
 * Reads a published snapshot back, refusing any file whose bytes differ from the index, or a root that does not match.
 * Review r7 §2.2 published-wrong-root: the caller names the root it expects (from its own snapshot, or from a record
 * the executor cannot change); the directory name, the index and the files must all be that root, or nothing is read.
 */
export function loadPublished(dir: string, expectedRoot: string): Snapshot {
  if (!/^[0-9a-f]{64}$/.test(expectedRoot)) throw new Error('loadPublished needs the expected root (64 hex digits)');
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { root_sha256: string; files: SnapshotFile[] };
  if (basename(dir) !== expectedRoot || index.root_sha256 !== expectedRoot) throw new Error(`${dir}: published root ${index.root_sha256.slice(0, 12)} under ${basename(dir).slice(0, 12)} is not the expected root ${expectedRoot.slice(0, 12)}`);
  if (rootOf(index.files) !== index.root_sha256) throw new Error(`${dir}: the index does not hash to its root`);
  const files = new Map<string, Buffer>();
  for (const f of index.files) {
    const bytes = readFileSync(join(dir, 'files', f.path));
    if (bytes.length !== f.bytes || sha256(bytes) !== f.sha256) throw new Error(`${dir}: files/${f.path} changed after publication`);
    files.set(f.path, bytes);
  }
  return { source: dir, files };
}

export function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
