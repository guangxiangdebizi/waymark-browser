import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveEnginePolicy, type ConcreteEngine } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { identityLedger } from '../persona/identityLedger.js';
import { bounded } from '../runtimeHelpers.js';

/**
 * Whether sign-ins outlive the browser (#143). On Windows, Chrome, Edge and Chromium encrypt cookies with the data
 * protection of the session they run in. Where that fails they accept cookies, show the user as signed in and write
 * none to disk, without a word. So Waymark asks Windows itself, in the same session: one CryptProtectData /
 * CryptUnprotectData round trip over random bytes, in memory. Nothing is stored and only the verdict is printed.
 */
export type CookieProtection = 'works' | 'fails' | 'unknown';

const ROUND_TRIP = `
try { Add-Type -AssemblyName System.Security -ErrorAction Stop } catch { 'unknown'; exit }
try {
  $plain = New-Object byte[] 16
  (New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($plain)
  $sealed = [Security.Cryptography.ProtectedData]::Protect($plain, $null, 'CurrentUser')
  $opened = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, 'CurrentUser')
  if ([Convert]::ToBase64String($plain) -ceq [Convert]::ToBase64String($opened)) { 'works' } else { 'fails' }
} catch {
  $cause = $_.Exception
  while ($cause.InnerException) { $cause = $cause.InnerException }
  if ($cause -is [Security.Cryptography.CryptographicException]) { 'fails' } else { 'unknown' }
}
`;

/** ProtectedData is .NET's name for the two calls. A PowerShell that is missing or locked down says nothing about Windows. */
export async function windowsRoundTrip(): Promise<CookieProtection> {
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ROUND_TRIP], { timeout: 120_000, windowsHide: true });
  const verdict = stdout.trim();
  return verdict === 'works' || verdict === 'fails' ? verdict : 'unknown';
}

const KEEP_MS = 10 * 60_000;
/** How long a browser waits for Windows before it starts all the same. */
const PATIENCE_MS = 10_000;

/** The verdict for this process's session, asked again after ten minutes. Other systems have no such failure. */
export class SavedSignIns {
  private asked?: { at: number; verdict: Promise<CookieProtection> };
  last?: CookieProtection;

  constructor(private readonly ask: () => Promise<CookieProtection> = windowsRoundTrip, private readonly platform: NodeJS.Platform = process.platform, private readonly now = Date.now, private readonly patienceMs = PATIENCE_MS) {}

  /**
   * No answer takes nothing back: what Windows said before still holds. One that a busy computer gives late counts from
   * then on, although whoever asked did not wait for it.
   */
  check(): Promise<CookieProtection> {
    if (this.platform !== 'win32') return Promise.resolve(this.last = 'works');
    if (!this.asked || this.now() - this.asked.at > KEEP_MS) {
      this.asked = { at: this.now(), verdict: this.ask().catch((): CookieProtection => 'unknown').then(verdict => this.last = verdict === 'unknown' ? this.last ?? verdict : verdict) };
    }
    return bounded(this.asked.verdict, this.patienceMs).catch(() => this.last ??= 'unknown');
  }
}

let current = new SavedSignIns();
export const savedSignIns = () => current;
/** Another check in place of the real one (tests); returns the way back. */
export function replaceSavedSignIns(next: SavedSignIns): () => void {
  const before = current;
  current = next;
  return () => { current = before; };
}

const NAMES: Partial<Record<ConcreteEngine, string>> = { chrome: 'Google Chrome', edge: 'Microsoft Edge', chromium: 'Chromium' };
export const encryptsItsCookies = (engine: ConcreteEngine): boolean => engine in NAMES;

/** The name of the engine a profile runs in when that engine encrypts its cookies: not Electron's own tabs, nor Firefox. */
export function encryptingEngine(config: AppConfig, profile: string, desktop: boolean): string | undefined {
  const policy = identityLedger.latest(profile)?.engine ?? resolveEnginePolicy(config, profile);
  return NAMES[policy === 'electron' && !desktop ? 'chromium' : policy === 'auto' ? 'chrome' : policy as ConcreteEngine];
}

/** A message key of src/app/shell/i18n/*.json; {0} is the engine. */
export const SIGN_IN_WARNING = 'Windows 无法在 Waymark 所在的会话里加密 Cookie，{0} 不会保存它们：在这里登录只到浏览器关闭为止。';
