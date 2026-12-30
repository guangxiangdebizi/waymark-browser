import { spawn } from 'node:child_process';
import { createDecipheriv, createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fromRoot } from '../../core/paths.js';
import { domainMatches, readCdpCookies, type CookieRecord } from '../Cookies.js';
import { discoverSources, type CookieChannel, type DiscoveredSource } from './browserDiscovery.js';
import { expandSsoDomains, fingerprintBound, pickFreshest, regionalVariants } from './ssoDomains.js';

/**
 * Pulls cookies out of a discovered browser (#8). Channel A reads them live over DevTools (readCdpCookies) or a BrowserOS
 * MCP bridge; Channel B copies the disk SQLite read-only via decrypt_helper.py, which returns the unwrapped OS key and the
 * still-encrypted rows, and the AES is done here with node:crypto (no pip packages). SSO companion domains are folded in
 * and duplicate cookies resolved by freshness. Plaintext cookie values and keys are returned to the caller, never logged.
 */

export interface ExtractOptions {
  domains?: string[];
  includeSso?: boolean;
  maxRows?: number;
  pythonCommand?: string;
  pythonFallback?: string;
  mcpEndpoint?: string;
  /** Tests: another system, and a stand-in for its keyring command. */
  host?: { platform?: NodeJS.Platform; secretTool?: string[] };
}

export interface ExtractResult { cookies: Array<CookieRecord & { lastAccessed?: number }>; warnings: string[]; v20Skipped: number; channel: CookieChannel }

interface HelperRow { host: string; name: string; path: string; valueB64?: string; value?: string; plain?: string; expires: number; secure: number; httpOnly: number; sameSite: number; lastAccess: number }
interface HelperReply { scheme?: 'v10-gcm' | 'cbc' | 'plain'; keyB64?: string; /** Linux: the keys to try for each prefix of a sealed value. */ keysB64?: Record<string, string[]>; rows?: HelperRow[]; v20Skipped?: number; warnings?: string[]; error?: string }

/** macOS Keychain service/account per Chromium brand ("<Brand> Safe Storage"). */
const KEYCHAIN: Record<string, string> = { chrome: 'Chrome', chromium: 'Chromium', edge: 'Microsoft Edge', brave: 'Brave', vivaldi: 'Vivaldi', arc: 'Arc', browseros: 'BrowserOS' };
/** What Chromium calls itself in the Linux login keyring (attribute "application"). Edge and Vivaldi use the name of the build they come from. */
const KEYRING: Record<string, string> = { chrome: 'chrome', vivaldi: 'chrome', brave: 'brave' };

function helperPath(): string {
  const candidates = [fromRoot('src/browser/cookies/decrypt_helper.py'), fromRoot('browser/cookies/decrypt_helper.py')];
  try { candidates.unshift(fileURLToPath(new URL('./decrypt_helper.py', import.meta.url))); } catch { /* not file:// */ }
  return candidates.find(existsSync) ?? candidates[candidates.length - 1];
}

function pickPython(opts: ExtractOptions): string {
  const configured = opts.pythonCommand;
  const primary = configured && /[\\/]/.test(configured) ? fromRoot(configured) : configured;
  if (primary && existsSync(primary)) return primary;
  // Not one that merely lies in C:\, where every account of the computer may put a folder.
  return opts.pythonFallback || configured || (process.platform === 'win32' ? 'python' : 'python3');
}

const sameSiteName = (n: number): CookieRecord['sameSite'] => (n === 2 ? 'Strict' : n === 0 ? 'None' : 'Lax');

/** Chrome prepends a 32-byte SHA-256 of the cookie's host to the plaintext on recent builds; strip it when present. */
function stripHostHash(plain: Buffer, host: string): Buffer {
  if (plain.length <= 32) return plain;
  const bare = host.replace(/^\./, '');
  for (const value of [host, bare]) if (createHash('sha256').update(value).digest().equals(plain.subarray(0, 32))) return plain.subarray(32);
  return plain;
}

function gcmDecrypt(enc: Buffer, key: Buffer, host: string): string | null {
  if (enc.length < 31) return null; // 3 (prefix) + 12 (nonce) + 16 (tag)
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, enc.subarray(3, 15));
    decipher.setAuthTag(enc.subarray(enc.length - 16));
    return stripHostHash(Buffer.concat([decipher.update(enc.subarray(15, enc.length - 16)), decipher.final()]), host).toString('utf8');
  } catch { return null; }
}

function cbcDecrypt(enc: Buffer, key: Buffer, host: string): string | null {
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
    const text = stripHostHash(Buffer.concat([decipher.update(enc.subarray(3)), decipher.final()]), host).toString('utf8');
    // This cipher does not notice a wrong key by itself. A cookie has no control characters, and noise nearly always has.
    return /[\0-\x1f\x7f]/.test(text) ? null : text;
  } catch { return null; }
}

/** Turn the helper's rows into cookie records, doing the per-cookie AES here; v20 and undecryptable rows drop out. */
function decodeRows(reply: HelperReply, warnings: string[]): Array<CookieRecord & { lastAccessed?: number }> {
  const only = reply.keyB64 ? [Buffer.from(reply.keyB64, 'base64')] : undefined, keys = Object.fromEntries(Object.entries(reply.keysB64 ?? {}).map(([prefix, list]) => [prefix, list.map(key => Buffer.from(key, 'base64'))]));
  const out: Array<CookieRecord & { lastAccessed?: number }> = [];
  let sealed = 0;
  for (const row of reply.rows ?? []) {
    let value: string | null;
    if (reply.scheme === 'plain') value = row.value ?? '';
    else {
      const enc = Buffer.from(row.valueB64 ?? '', 'base64'), prefix = enc.subarray(0, 3).toString('latin1');
      if (!enc.length) value = row.plain ?? '';
      else if (prefix === 'v20') continue;
      else value = (only ?? keys[prefix] ?? []).reduce<string | null>((found, key) => found ?? (reply.scheme === 'v10-gcm' ? gcmDecrypt(enc, key, row.host) : cbcDecrypt(enc, key, row.host)), null);
    }
    if (value === null) { sealed++; continue; }
    out.push({ name: row.name, value, domain: row.host, path: row.path || '/', expires: row.expires || 0, httpOnly: !!row.httpOnly, secure: !!row.secure, sameSite: sameSiteName(row.sameSite), session: !row.expires, lastAccessed: row.lastAccess });
  }
  if (sealed && out.length && !warnings.length) warnings.push(`${sealed} cookie(s) could not be decrypted and were skipped.`);
  if (!out.length && !warnings.length) warnings.push('No cookies could be decrypted from the disk store; the browser may need to be closed, or its keyring was unavailable.');
  return out;
}

async function runDecryptHelper(source: DiscoveredSource, opts: ExtractOptions): Promise<HelperReply> {
  const service = `${KEYCHAIN[source.browser] ?? 'Chromium'} Safe Storage`;
  const request = { family: source.family, platform: opts.host?.platform ?? process.platform, ...(opts.host?.secretTool ? { secretTool: opts.host.secretTool } : {}), cookieDb: source.cookieDb, localState: source.localState, keychainService: service, keychainAccount: KEYCHAIN[source.browser] ?? 'Chromium', keyring: KEYRING[source.browser] ?? 'chromium', maxRows: opts.maxRows ?? 5000 };
  return await new Promise<HelperReply>((resolve, reject) => {
    const child = spawn(pickPython(opts), ['-I', helperPath()], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-2000); });
    child.on('error', error => reject(new Error(`cannot run python for cookie decryption: ${error.message}`)));
    const timer = setTimeout(() => { child.kill(); reject(new Error('cookie decryption timed out')); }, 20000);
    timer.unref?.();
    child.on('close', code => { clearTimeout(timer); try { resolve(JSON.parse(out || '{}')); } catch { reject(new Error(`cookie decryptor returned no JSON (exit ${code}): ${err.slice(0, 200)}`)); } });
    child.stdin.end(JSON.stringify(request));
  });
}

/** Best-effort live read over a BrowserOS MCP / CDP bridge; returns null on any failure so disk extraction can take over. */
async function readMcpCookies(endpoint: string): Promise<CookieRecord[] | null> {
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 1, method: 'Storage.getCookies', jsonrpc: '2.0', params: {} }), signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) return null;
    const body = await response.json() as { result?: { cookies?: CookieRecord[] }; cookies?: CookieRecord[] };
    return body.result?.cookies ?? body.cookies ?? null;
  } catch { return null; }
}

function finalize(raw: Array<CookieRecord & { lastAccessed?: number }>, asked: string[], warnings: string[], v20Skipped: number, channel: CookieChannel): ExtractResult {
  const filters = asked.length ? [...asked, ...regionalVariants(asked, raw.map(c => c.domain ?? ''))] : asked;
  const scoped = raw.filter(c => c.name && c.domain && domainMatches(c.domain, filters.length ? filters : undefined));
  const cookies = pickFreshest(scoped);
  const bound = [...new Set(cookies.filter(c => fingerprintBound(c.name)).map(c => c.name))];
  const out = [...warnings];
  if (bound.length) out.push(`These cookies are bound to the original TLS session/fingerprint and may not authenticate once copied: ${bound.slice(0, 6).join(', ')}.`);
  return { cookies, warnings: out, v20Skipped, channel };
}

/** Choose which discovered profile to import from, given a "browser" or "browser:profile" selector. */
export function selectSource(sources: DiscoveredSource[], fromBrowser: string): DiscoveredSource {
  const [name, profile] = fromBrowser.toLowerCase().split(':');
  const matches = sources.filter(s => s.browser === name);
  if (!matches.length) throw new Error(`No installed browser "${name}". Found: ${[...new Set(sources.map(s => s.browser))].join(', ') || 'none'}. Run cookies {"action":"sources"} to list them.`);
  if (profile) {
    const exact = matches.find(s => s.profile.toLowerCase() === profile);
    if (!exact) throw new Error(`Browser ${name} has no profile "${profile}". Profiles: ${matches.map(s => s.profile).join(', ')}.`);
    return exact;
  }
  return matches.find(s => s.profile === 'Default') ?? matches.find(s => !s.locked) ?? matches[0];
}

/** Read a discovered source: live channel first (CDP / BrowserOS MCP), then the read-only disk SQLite channel. */
export async function extractFromSource(source: DiscoveredSource, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const filters = expandSsoDomains(opts.domains, opts.includeSso !== false);
  if (source.liveEndpoint) {
    const raw = source.channel === 'browseros-mcp' ? await readMcpCookies(opts.mcpEndpoint ?? source.liveEndpoint) : await readCdpCookies(source.liveEndpoint).catch(() => null);
    if (raw && raw.length) return finalize(raw, filters, [], 0, source.channel);
  }
  const reply = await runDecryptHelper(source, opts);
  if (reply.error) throw new Error(`Cookie extraction failed for ${source.displayName}: ${reply.error}`);
  const warnings = reply.warnings ?? [];
  return finalize(decodeRows(reply, warnings), filters, warnings, reply.v20Skipped ?? 0, 'sqlite');
}

/** Discover installed browsers and extract from the one named by `fromBrowser`. */
export async function importFromBrowser(fromBrowser: string, opts: ExtractOptions = {}): Promise<ExtractResult & { source: DiscoveredSource }> {
  const source = selectSource(discoverSources(), fromBrowser);
  return { ...await extractFromSource(source, opts), source };
}
