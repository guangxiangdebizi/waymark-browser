import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { findEngineExecutable } from '../../src/browser/engine/ExternalEngines.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { loadConfig } from '../../src/config.js';
import { replaceProfiles } from '../../src/profiles.js';
import type { AppConfig } from '../../src/types.js';

export const installed = (['chrome', 'edge', 'chromium'] as const).filter(engine => findEngineExecutable(engine));

/** A headless Waymark with one anonymous profile, `anon`, on an installed browser. */
export async function netRuntime(t: TestContext, change: (config: AppConfig) => void = () => undefined) {
  const root = mkdtempSync(join(tmpdir(), 'wm-netlog-')), config = loadConfig('server', { quiet: true });
  config.settingsFile = join(root, 'settings.json');
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), engine: installed[0] });
  config.browser.ambientMouse.enabled = false;
  config.audit = { directory: join(root, 'audit'), captureScreenshots: false };
  config.downloads = { directory: join(root, 'downloads') };
  config.taskDirectory = join(root, 'tasks');
  config.network = { ...config.network!, checkEgress: false };
  const profiles = { anon: { cookies: { anonymous: true } }, person: {} };
  // The settings file is read again before a tab opens.
  writeFileSync(config.settingsFile, JSON.stringify({ profiles }));
  replaceProfiles(config, profiles);
  change(config);
  const audit = new AuditLog(config.audit.directory), runtime = new BrowserRuntime(config, audit, await createCapabilities(config));
  await runtime.launch();
  t.after(async () => { await runtime.close(); for (let i = 0; i < 20; i++) try { rmSync(root, { recursive: true, force: true }); return; } catch { await new Promise(done => setTimeout(done, 200)); } });
  return { root, config, audit, runtime, log: runtime.netlog!, open: async (url: string, profile = 'anon') => (await runtime.tabs('new', undefined, url, { profile }) as { id: number }).id };
}

/** Every byte of the record, bodies and finished lines unpacked, as whoever finds the files could read it. */
export function rawRecord(root: string): string {
  let all = '';
  const walk = (folder: string) => { for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) { walk(path); continue; }
    const bytes = readFileSync(path);
    if (name.endsWith('.pack')) all += packs(bytes); else all += (name.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('latin1');
  } };
  walk(root);
  return all;
}
function packs(bytes: Buffer): string {
  let text = '';
  // Gzip members one after another: Node unpacks them all in one go.
  if (bytes.length) text = gunzipSync(bytes).toString('latin1');
  return text;
}
export async function until<T>(look: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ;) {
    const found = await look();
    if (found) return found as NonNullable<T>;
    if (Date.now() > end) throw new Error(`Not within ${ms} ms: ${look}`);
    await new Promise(done => setTimeout(done, 60));
  }
}
