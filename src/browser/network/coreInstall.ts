import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { CoreOptions } from '../../core/networkSettings.js';
import { CoreError, failure, type CoreCause } from './coreFailure.js';
import { atomicWrite, readLimited, ResponseTooLarge, sha256 } from './mihomo.js';

const exec = promisify(execFile);
export const CORE_VERSION = 'v1.19.34';
const ARCHIVE_LIMIT = 40 * 1024 * 1024;
// MetaCubeX/mihomo release-asset SHA-256s for this pinned release.
const releases: Record<string, [string, string]> = {
  'win32-x64': ['windows-amd64-compatible.zip', 'cd6738d4648cc1a5f48049a1343b697ab510889d648f045c5c780fc1ab443a79'],
  'win32-arm64': ['windows-arm64.zip', '076cb04a21377675bcf009b8d1dd83006ce2464aa537e37bce1faf6d3504f554'],
  'darwin-x64': ['darwin-amd64-compatible.gz', '703bceaa494732fa456f47e6ac2f06bf0bc5593d4c927d5f61e10f1a31039c37'],
  'darwin-arm64': ['darwin-arm64.gz', '1a7a20eca63fbbaec90137717465bfde488d0db2a3a79b8fadebf9b2545b6e4c'],
  'linux-x64': ['linux-amd64-compatible.gz', '2763f5b414527f7baf6dc57e3f82f3ab561eedf34bfd7c2f2cde1f7e592efe06'],
  'linux-arm64': ['linux-arm64.gz', 'daaf78a6240a282cdfd75bcbf98fe321f6bd52765cc29e79f344191198f0b50f']
};

/** The pinned release asset for a platform: its file name, SHA-256 and archive kind. */
export interface CoreArtifact { file: string; sha256: string; ext: 'zip' | 'gz' }
export function platformArtifact(platform: string = process.platform, arch: string = process.arch): CoreArtifact | undefined {
  const release = releases[`${platform}-${arch}`];
  if (!release) return undefined;
  const [stem, ext] = release[0].split('.');
  return { file: `mihomo-${stem}-${CORE_VERSION}.${ext}`, sha256: release[1], ext: ext as CoreArtifact['ext'] };
}

export interface InstallOptions extends Partial<Omit<CoreOptions, 'binary' | 'timeoutSeconds'>> {
  signal?: AbortSignal;
  /** Total deadline across every origin (network.core.timeoutSeconds; default 300 s). */
  timeoutMs?: number;
  /** An origin that delivers no byte for this long is abandoned for the next (default 30 s). */
  stallMs?: number;
  fetch?: typeof fetch;
  /** Test seam: the pin stays code, never settings. */
  artifact?: CoreArtifact;
}

class Stalled extends Error {}
interface Origin { label: string; read(signal: AbortSignal): Promise<Buffer> }

async function readArchiveFile(path: string, signal: AbortSignal): Promise<Buffer> {
  const handle = await open(path, 'r');
  try {
    if ((await handle.stat()).size > ARCHIVE_LIMIT) throw new ResponseTooLarge();
    return await handle.readFile({ signal });
  } finally { await handle.close(); }
}

async function download(fetchFn: typeof fetch, url: string, outer: AbortSignal, stallMs: number): Promise<Buffer> {
  const stall = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => stall.abort(new Stalled()), stallMs); };
  arm();
  const signal = AbortSignal.any([outer, stall.signal]);
  try {
    const response = await fetchFn(url, { signal, redirect: 'follow', credentials: 'omit' });
    if (response.url && !response.url.startsWith('https:')) { void response.body?.cancel().catch(() => undefined); throw new Error('redirected off HTTPS'); }
    return await readLimited(response, ARCHIVE_LIMIT, signal, arm);
  } finally { clearTimeout(timer); }
}

function originsOf(options: InstallOptions, artifact: CoreArtifact, fetchFn: typeof fetch, stallMs: number): Origin[] {
  const fill = (template: string) => template.replace(/\{file\}/g, encodeURIComponent(artifact.file)).replace(/\{version\}/g, encodeURIComponent(CORE_VERSION));
  return [
    ...(options.archive ? [{ label: 'archive', read: (signal: AbortSignal) => readArchiveFile(options.archive!, signal) }] : []),
    ...(options.sources ?? []).map((source, i) => ({ label: `source-${i + 1}`, read: (signal: AbortSignal) => download(fetchFn, fill(source), signal, stallMs) })),
    ...(options.github ?? true ? [{ label: 'github', read: (signal: AbortSignal) => download(fetchFn, `https://github.com/MetaCubeX/mihomo/releases/download/${CORE_VERSION}/${artifact.file}`, signal, stallMs) }] : [])
  ];
}

const causeOf = (error: unknown, deadline: AbortSignal): CoreCause =>
  error instanceof ResponseTooLarge ? 'size' : (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : deadline.aborted ? 'deadline' : 'transport';

/** The first origin, in configured order, whose bytes match the pin; nothing unverified is ever extracted. */
async function fetchVerified(options: InstallOptions, artifact: CoreArtifact): Promise<Buffer> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 300_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const outcomes: string[] = [];
  const causes = new Set<CoreCause>();
  for (const origin of originsOf(options, artifact, options.fetch ?? fetch, options.stallMs ?? 30_000)) {
    options.signal?.throwIfAborted();
    if (deadline.aborted) { causes.add('deadline'); outcomes.push(`${origin.label}:deadline`); continue; }
    let cause: CoreCause;
    try {
      const bytes = await origin.read(signal);
      if (sha256(bytes) === artifact.sha256) return bytes;
      cause = 'integrity';
    } catch (error) {
      options.signal?.throwIfAborted();
      cause = causeOf(error, deadline);
    }
    causes.add(cause);
    outcomes.push(`${origin.label}:${cause}`);
  }
  // Integrity and size failures are deterministic; a stalled or broken transport may recover.
  const cause: CoreCause = causes.has('integrity') ? 'integrity' : causes.has('transport') ? 'transport' : causes.has('deadline') ? 'deadline' : [...causes][0] ?? 'unavailable';
  throw new CoreError(failure({ stage: 'install', cause, origins: outcomes.join(','), permanent: !causes.has('transport') && !causes.has('deadline') }));
}

/** Windows' own tar, by its path: started from Git Bash, `tar.exe` on the PATH is GNU tar, which cannot read a zip. */
const WINDOWS_TAR = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

async function extract(archive: Buffer, artifact: CoreArtifact, folder: string, signal?: AbortSignal): Promise<Buffer> {
  try {
    if (artifact.ext === 'gz') return gunzipSync(archive, { maxOutputLength: 100 * 1024 * 1024 });
    const zip = join(folder, `${randomBytes(8).toString('hex')}.zip`);
    try {
      await writeFile(zip, archive, { mode: 0o600, flag: 'wx' });
      const args = { windowsHide: true, timeout: 30_000, ...(signal ? { signal } : {}) };
      const listing = await exec(WINDOWS_TAR, ['-tf', zip], args);
      const matches = listing.stdout.split(/\r?\n/).filter(name => /^[a-z0-9_.-]+\.exe$/i.test(name));
      if (matches.length !== 1) throw new Error('Unexpected Mihomo archive contents');
      return (await exec(WINDOWS_TAR, ['-xOf', zip, matches[0]], { ...args, encoding: 'buffer', maxBuffer: 100 * 1024 * 1024 })).stdout;
    } finally { await unlink(zip).catch(() => undefined); }
  } catch {
    signal?.throwIfAborted();
    throw new CoreError(failure({ stage: 'install', cause: 'archive', permanent: true }));
  }
}

/**
 * Places the pinned core under `root/<version>` (issue #52). On a cache miss it tries the offline archive, then each
 * administrator-configured HTTPS source, then the GitHub release (unless network.core.github is false), within one
 * total deadline; a source that stalls is abandoned for the next. Every candidate must match the built-in SHA-256
 * pin before extraction. Cancelling `signal` stops every attempt.
 */
export async function installMihomo(root: string, options: InstallOptions = {}): Promise<string> {
  const artifact = options.artifact ?? platformArtifact();
  if (!artifact) throw new CoreError(failure({ stage: 'install', cause: 'unsupported', permanent: true }));
  const folder = join(root, CORE_VERSION);
  const binary = join(folder, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo');
  const expected = await readFile(`${binary}.sha256`, 'utf8').catch(() => '');
  const cached = await readFile(binary).catch(() => undefined);
  if (cached && expected && sha256(cached) === expected) return binary;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const payload = await extract(await fetchVerified(options, artifact), artifact, folder, options.signal);
  options.signal?.throwIfAborted();
  await atomicWrite(binary, payload, 0o700);
  await atomicWrite(`${binary}.sha256`, sha256(payload));
  return binary;
}
