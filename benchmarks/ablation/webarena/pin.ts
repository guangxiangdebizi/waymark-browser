import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { sha256 } from '../canonical.js';

/**
 * The pinned WebArena task list (review r6 §6.3 W1). Question: is the list we compile exactly the official one the
 * study names? Invariant: nothing is compiled from bytes whose SHA-256 is not the pinned digest; a mismatch (a
 * different commit, a truncated download, an HTML error page, a local edit) stops before any task is read. The file is
 * cached outside the repository (it is upstream data, not ours to commit): $WM_ABLATION_CACHE or ~/.cache/wm-ablation.
 *
 * Source: https://github.com/web-arena-x/webarena (Apache-2.0), commit dce04686a56253aefba7b18a4fa0937cf1dc987b,
 * config_files/test.raw.json.
 */

export const WEBARENA_REPO = 'https://github.com/web-arena-x/webarena';
export const WEBARENA_COMMIT = 'dce04686a56253aefba7b18a4fa0937cf1dc987b';
export const RAW_MANIFEST_PATH = 'config_files/test.raw.json';
export const RAW_MANIFEST_SHA256 = '7b50386fd69163dbc05d615d834df4c6ed2c35596e97a1b10d17451c02537652';
export const RAW_MANIFEST_URL = `https://raw.githubusercontent.com/web-arena-x/webarena/${WEBARENA_COMMIT}/${RAW_MANIFEST_PATH}`;
/** The release label every compiled row carries: benchmark, commit and file digest. */
export const WEBARENA_RELEASE = `webarena@${WEBARENA_COMMIT.slice(0, 7)}/test.raw.json@${RAW_MANIFEST_SHA256.slice(0, 12)}`;

export class PinnedManifestError extends Error {}

export const cacheRoot = () => process.env.WM_ABLATION_CACHE || join(homedir(), '.cache', 'wm-ablation');
export const pinnedManifestPath = (root = cacheRoot()) => join(root, 'webarena', WEBARENA_COMMIT, RAW_MANIFEST_PATH);

/** The bytes, only when they hash to the pinned digest (fail closed). */
export function verifyPinned(bytes: Buffer, expected = RAW_MANIFEST_SHA256): Buffer {
  const got = sha256(bytes);
  if (got !== expected) throw new PinnedManifestError(`WebArena ${RAW_MANIFEST_PATH}: SHA-256 ${got} is not the pinned ${expected}; nothing was compiled`);
  return bytes;
}

/** Reads the cached pinned file and checks its digest; a missing or different file stops (nothing is fetched here). */
export function loadPinnedManifest(path = pinnedManifestPath()): Buffer {
  if (!existsSync(path)) throw new PinnedManifestError(`WebArena ${RAW_MANIFEST_PATH} is not cached at ${path}; run: npx tsx benchmarks/ablation/webarena/fetch.ts`);
  return verifyPinned(readFileSync(path));
}

export type Fetcher = (url: string) => Promise<{ status: number; body: Buffer }>;

const httpFetcher: Fetcher = async url => {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
};

/**
 * Puts the pinned file into the cache: from a local copy (`from`, e.g. the reviewer's scratch copy) or by download
 * from the pinned commit. The bytes are checked before anything is written; the cache file is written whole (temporary
 * file, then rename), so a failed or wrong download leaves no file behind.
 */
export async function fetchPinnedManifest(options: { from?: string; root?: string; fetcher?: Fetcher } = {}): Promise<{ path: string; sha256: string; bytes: number; source: string }> {
  const path = pinnedManifestPath(options.root);
  let bytes: Buffer, source: string;
  if (options.from) { bytes = readFileSync(options.from); source = options.from; }
  else {
    const got = await (options.fetcher ?? httpFetcher)(RAW_MANIFEST_URL);
    if (got.status !== 200) throw new PinnedManifestError(`GET ${RAW_MANIFEST_URL} returned HTTP ${got.status}; nothing was cached`);
    bytes = got.body; source = RAW_MANIFEST_URL;
  }
  verifyPinned(bytes);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
  return { path, sha256: RAW_MANIFEST_SHA256, bytes: bytes.length, source };
}
