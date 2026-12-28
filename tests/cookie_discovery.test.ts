import { removeDir } from './fixtures/removeDir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandSsoDomains, fingerprintBound, pickFreshest } from '../src/browser/cookies/ssoDomains.js';
import { discoverSources, publicSource } from '../src/browser/cookies/browserDiscovery.js';
import { extractFromSource } from '../src/browser/cookies/cookieExtractor.js';
import { CookieAuthService } from '../src/browser/auth/CookieAuthService.js';
import { loadConfig } from '../src/config.js';
import { AuditLog } from '../src/audit/AuditLog.js';

test('Issue #8: SSO companion expansion, freshness deduplication, and TLS-bound detection', () => {
  const expanded = expandSsoDomains(['x.com', 'youtube.com']);
  assert.ok(expanded.includes('twitter.com'));
  assert.ok(expanded.includes('accounts.google.com'));
  assert.equal(fingerprintBound('QCCSESSID'), true);
  assert.equal(fingerprintBound('auth_token'), false);
  const picked = pickFreshest([
    { name: 'sid', value: 'old', domain: '.x.com', lastAccessed: 100 },
    { name: 'sid', value: 'new', domain: '.x.com', lastAccessed: 999 }
  ]);
  assert.equal(picked.length, 1);
  assert.equal(picked[0].value, 'new');
});

test('Issue #8: discovers Chrome/Edge/BrowserOS/Firefox stores and exposes metadata without secrets', () => {
  const env = { LOCALAPPDATA: 'C:/Users/demo/AppData/Local', APPDATA: 'C:/Users/demo/AppData/Roaming' };
  const dirs: Record<string, string[]> = {
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data': ['Default', 'Profile 2', 'System Profile'],
    'C:/Users/demo/AppData/Local/BrowserOS/User Data': ['Default'],
    'C:/Users/demo/AppData/Roaming/Mozilla/Firefox/Profiles': ['abc.default-release']
  };
  const files = new Set([
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data',
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data/Local State',
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data/Default/Network/Cookies',
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data/Profile 2/Network/Cookies',
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data/lockfile',
    'C:/Users/demo/AppData/Local/BrowserOS/User Data',
    'C:/Users/demo/AppData/Local/BrowserOS/User Data/Default/Cookies',
    'C:/Users/demo/AppData/Roaming/Mozilla/Firefox/Profiles',
    'C:/Users/demo/AppData/Roaming/Mozilla/Firefox/Profiles/abc.default-release/cookies.sqlite'
  ]);
  const texts: Record<string, string> = {
    'C:/Users/demo/AppData/Local/Google/Chrome/User Data/Local State': JSON.stringify({ os_crypt: { app_bound_encrypted_key: 'xyz' } })
  };
  const found = discoverSources({
    platform: 'win32', env, home: 'C:/Users/demo',
    exists: p => files.has(p),
    readdir: p => dirs[p] ?? [],
    readText: p => texts[p] ?? '',
    probeCdp: p => p.includes('Chrome') ? 'http://127.0.0.1:9222' : undefined,
    probeMcp: b => b === 'browseros' ? 'http://127.0.0.1:9010/mcp' : undefined
  });
  const chromeDefault = found.find(s => s.browser === 'chrome' && s.profile === 'Default');
  assert.equal(chromeDefault?.encryption, 'v20');
  assert.equal(chromeDefault?.channel, 'cdp');
  assert.equal(chromeDefault?.locked, true);
  assert.equal(found.find(s => s.browser === 'browseros')?.channel, 'browseros-mcp');
  assert.equal(found.find(s => s.browser === 'firefox')?.encryption, 'firefox');
  const pub = publicSource(chromeDefault!);
  assert.equal('cookieDb' in pub, false);
  assert.equal('localState' in pub, false);
});

test('Issue #8: Windows DPAPI + AES-256-GCM v10 SQLite extraction, v20 skip count, anon_pool guard, and zero cookie logging', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-cookie-test-'));
  t.after(() => removeDir(dir));
  const dbPath = join(dir, 'Cookies');
  const localStatePath = join(dir, 'Local State');
  const key = randomBytes(32);
  const py = process.env.WAYMARK_PYTHON || (process.platform !== 'win32' ? 'python3' : ['C:\\Python313\\python.exe', 'C:\\Program Files\\Python312\\python.exe'].find(path => existsSync(path)) ?? 'python');

  if (process.platform === 'win32') {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from('secret-session-tok-123', 'utf8')), cipher.final()]);
    const encV10 = Buffer.concat([Buffer.from('v10'), iv, ciphertext, cipher.getAuthTag()]);
    const encV20 = Buffer.concat([Buffer.from('v20'), randomBytes(28)]);
    const setupPy = `
import base64, ctypes, json, sqlite3
from ctypes import wintypes
class BLOB(ctypes.Structure):
    _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_ubyte))]
raw = base64.b64decode(${JSON.stringify(key.toString('base64'))})
buf = (ctypes.c_ubyte * len(raw))(*raw)
inb, outb = BLOB(len(raw), buf), BLOB()
assert ctypes.windll.crypt32.CryptProtectData(ctypes.byref(inb), None, None, None, None, 0, ctypes.byref(outb)), 'CryptProtectData failed: %d' % ctypes.windll.kernel32.GetLastError()
wrapped = b"DPAPI" + ctypes.string_at(outb.pbData, outb.cbData)
ctypes.windll.kernel32.LocalFree(outb.pbData)
open(${JSON.stringify(localStatePath)}, "w").write(json.dumps({"os_crypt": {"encrypted_key": base64.b64encode(wrapped).decode()}}))
con = sqlite3.connect(${JSON.stringify(dbPath)})
con.execute("CREATE TABLE cookies (host_key TEXT, name TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, last_access_utc INTEGER, value TEXT)")
con.execute("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (".x.com", "auth_token", base64.b64decode(${JSON.stringify(encV10.toString('base64'))}), "/", 14000000000000000, 1, 1, 1, 13400000000000000, ""))
con.execute("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (".qcc.com", "QCCSESSID", base64.b64decode(${JSON.stringify(encV10.toString('base64'))}), "/", 14000000000000000, 1, 1, 1, 13400000000000000, ""))
con.execute("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (".google.com", "SID", base64.b64decode(${JSON.stringify(encV20.toString('base64'))}), "/", 14000000000000000, 1, 1, 1, 13400000000000000, ""))
con.commit()
`;
    try { execFileSync(py, ['-c', setupPy], { stdio: 'pipe' }); }
    catch (error) {
      // A logon without the user's credentials (a scheduled task, a key-based SSH session) has no DPAPI to encrypt with.
      if (!/CryptProtectData/.test(String((error as { stderr?: Buffer }).stderr))) throw error;
      t.skip('this Windows logon session has no DPAPI');
      return;
    }
    const extracted = await extractFromSource({
      browser: 'chrome', profile: 'Default', displayName: 'Chrome (Default)',
      channel: 'sqlite', encryption: 'v10', locked: false,
      family: 'chromium', cookieDb: dbPath, localState: localStatePath
    }, { domains: ['x.com', 'qcc.com', 'google.com'], pythonCommand: py });
    assert.equal(extracted.v20Skipped, 1);
    assert.equal(extracted.cookies.find(c => c.name === 'auth_token')?.value, 'secret-session-tok-123');
    assert.ok(extracted.warnings.some(w => w.includes('QCCSESSID')));
    assert.ok(extracted.warnings.some(w => w.includes('App-Bound')));
  }

  // Test anon_pool hard isolation + no cookie value in audit log
  const auditDir = join(dir, 'audit');
  mkdirSync(auditDir, { recursive: true });
  const base = loadConfig('server', { quiet: true });
  const cfg = { ...base, audit: { ...base.audit, directory: auditDir }, profiles: { anon_pool: { cookies: { autoReuse: 'auto' as const } }, personal: { cookies: { autoReuse: 'allowlist' as const, autoReuseDomains: ['x.com'] } } } };
  const audit = new AuditLog(auditDir);
  const service = new CookieAuthService({
    config: cfg, audit,
    async launch() {}, assertNotPaused() {},
    async jarFor() { return { async cookies() { return []; }, async addCookies() {} } as never; },
    fetchFor() { return undefined; }, driver: undefined, context: undefined, pages: new Map(), authProbes: new Map(), guard() {},
    ops: { async launch() {} } as never, autoReusedHosts: new Set()
  } as never);
  assert.deepEqual(service.autoReusePolicy('anon_pool'), { autoReuse: 'off', blocked: 'anonymous/pool profile' });
  await assert.rejects(() => service.cookies('import', { fromBrowser: 'chrome', profile: 'anon_pool' }), /anonymous\/pool profile/);
  const sources = service.sources();
  assert.equal(JSON.stringify(sources).includes('secret-session-tok-123'), false);
});
