import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { applyLocalSettings, loadConfig } from '../src/config.js';
import { taskDefaults } from '../src/core/options.js';
import { checkSettings } from '../src/core/settingsCheck.js';
import { RUNTIME_SETTINGS, SETTINGS_SCHEMA, type SettingSpec } from '../src/core/settingsSchema.js';
import { settingsProvenance } from '../src/core/settingsProvenance.js';
import { removeDir } from './fixtures/removeDir.js';

const temp = () => mkdtempSync(join(tmpdir(), 'wm-138-'));
const json = (file: string, value: unknown) => { writeFileSync(file, JSON.stringify(value)); return file; };
const said = (raw: unknown, kind: 'config' | 'settings' = 'config') => checkSettings('f.json', raw, kind).map(item => item.message.replace('f.json: ', ''));

test('#138: the file from the report starts Waymark and gives one warning for each mistake, with the file, the path and the right place', () => {
  const root = temp(), warnings: string[] = [], { warn, log } = console;
  try {
    const settingsFile = join(root, 'none.json');
    const form = json(join(root, 'wm_config.json'), { settingsFile, server: { port: 9571 }, hygiene: { maxConcurrentNavigations: 3 }, browser: { headles: true, ambientMouse: { enabld: false } } });
    console.warn = (...parts: unknown[]) => { warnings.push(parts.join(' ')); };
    console.log = () => undefined;
    const config = loadConfig('server', { form, local: join(root, 'absent.json') });
    assert.equal(config.server.port, 9571);
    assert.deepEqual(warnings.map(line => line.replace('Waymark config warning: ', '')), [
      `${form}: "hygiene" is not a setting here. Did you mean "browser.hygiene"?`,
      `${form}: "browser.headles" is not a setting here. Did you mean "browser.headless"?`,
      `${form}: "browser.ambientMouse.enabld" is not a setting here. Did you mean "browser.ambientMouse.enabled"?`
    ]);
    assert.equal(settingsProvenance(config).problems?.length, 3, 'waymark doctor and the listing read them here');
    process.env.WAYMARK_STRICT_CONFIG = '1';
    assert.throws(() => loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true }), (error: Error) => /WAYMARK_STRICT_CONFIG/.test(error.message) && /browser\.hygiene/.test(error.message) && /headless/.test(error.message));
  } finally { Object.assign(console, { warn, log }); delete process.env.WAYMARK_STRICT_CONFIG; removeDir(root); }
});

test('#138: suggestions: a sibling typo first, the same key elsewhere, dotted keys, and none when nothing is near', () => {
  assert.deepEqual(said({ profiles: { jp: { cookie: { anonymous: true }, geo: 'JP' } }, anonymous: true, settle_ms: 1, 'browser.hygiene': {}, wibble: 1, proxy: { rules: [{ match: '*', sever: 'direct' }] } }), [
    '"profiles.jp.cookie" is not a setting here. Did you mean "profiles.jp.cookies"?',
    '"anonymous" is not a setting here. Did you mean "profiles.<name>.cookies.anonymous"?',
    '"settle_ms" is not a setting here. Did you mean "browser.settleMs"?',
    '"browser.hygiene" is not a setting here. Write it as nested objects: {"browser": {"hygiene": …}}',
    '"wibble" is not a setting here.',
    '"proxy.rules[0].sever" is not a setting here. Did you mean "proxy.rules[0].server"?'
  ]);
  assert.deepEqual(said({ $schema: 'x', '//': 'note', _note: 'x', capabilities: { plugins: [{ id: 'a', command: ['x'], weights: 'model.bin' }] }, profiles: { any: { typing: 'fast' } }, network: undefined }).length, 1, 'remarks and a plugin\'s own keys are left alone; network does not belong here');
  assert.match(said(JSON.parse('{"__proto__": {"x": 1}}'))[0], /__proto__/);
});

test('#138: a setting in a file that cannot set it is named too, in the runtime settings file and in the others', async () => {
  assert.deepEqual(said({ server: { port: 1 }, browser: { headless: true, geo: 'JP', ambientMouse: { enabled: true, marginPx: 3 }, hygeine: {} }, ecosystem: { autoDiscoverPlugins: true } }, 'settings'), [
    '"server" is not read from the runtime settings file. Set it in config/local.json or the file WAYMARK_CONFIG names.',
    '"browser.headless" is not read from the runtime settings file. Set it in config/local.json or the file WAYMARK_CONFIG names.',
    '"browser.ambientMouse.marginPx" is not read from the runtime settings file. Set it in config/local.json or the file WAYMARK_CONFIG names.',
    '"browser.hygeine" is not a setting here. Did you mean "browser.hygiene"?',
    '"ecosystem.autoDiscoverPlugins" is not read from the runtime settings file. Set it in config/local.json or the file WAYMARK_CONFIG names.'
  ]);
  assert.match(said({ network: { checkEgress: false } })[0], /only read from the runtime settings file/);

  // An edit while Waymark runs is checked when it is read.
  const root = temp(), settingsFile = json(join(root, 'settings.json'), { profiles: { a: { geo: 'JP' } } });
  const form = json(join(root, 'form.json'), { settingsFile, browser: { headless: true, userDataDir: join(root, 'data'), restoreWorkspace: false }, audit: { directory: join(root, 'audit') } });
  const config = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  config.network = { ...config.network!, checkEgress: false };
  const capabilities = await createLocalCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  try {
    await runtime.profiles();
    assert.equal(runtime.settingsProvenance().problems, undefined);
    json(settingsFile, { profiles: { a: { geo: 'JP', langauges: ['ja'] } } });
    await runtime.profiles();
    assert.deepEqual(runtime.settingsProvenance().problems, [`${resolve(settingsFile)}: "profiles.a.langauges" is not a setting here. Did you mean "profiles.a.languages"?`]);
    json(settingsFile, { profiles: { a: { geo: 'JP' } } });
    await runtime.profiles();
    assert.equal(runtime.settingsProvenance().problems, undefined);
  } finally { await runtime.close(); await capabilities.close?.(); removeDir(root); }
});

test('#138: RUNTIME_SETTINGS is what the loader reads from the runtime settings file, no more and no less', () => {
  const leaves = (spec: SettingSpec, path = ''): string[] => typeof spec === 'string' || 'list' in spec || 'map' in spec ? [path]
    : Object.entries(spec.fields).flatMap(([key, child]) => leaves(child, path ? `${path}.${key}` : key));
  const read = new Set<string>();
  // Every group present, every setting unset; what the loader looks at is noted. network is handed on whole to its own check.
  const watched = (spec: SettingSpec, path = ''): unknown => typeof spec === 'string' || 'list' in spec || 'map' in spec || path === 'network' ? undefined
    : new Proxy(Object.fromEntries(Object.entries(spec.fields).map(([key, child]) => [key, watched(child, path ? `${path}.${key}` : key)])), {
      get: (target, key) => { if (typeof key === 'string' && Object.hasOwn(target, key)) read.add(path ? `${path}.${key}` : key); return Reflect.get(target, key) as unknown; }
    });
  applyLocalSettings(loadConfig('server', { local: 'absent.json', quiet: true }), watched(SETTINGS_SCHEMA));
  const allowed = (path: string) => RUNTIME_SETTINGS.some(item => path === item || path.startsWith(`${item}.`));
  const all = leaves(SETTINGS_SCHEMA).map(path => path.startsWith('network.') ? 'network' : path);
  assert.deepEqual(all.filter(path => allowed(path) && !read.has(path)), [], 'listed, but ignored by the loader');
  assert.deepEqual(all.filter(path => !allowed(path) && read.has(path)), [], 'read by the loader, but reported as ignored');
});

test('#138: every shipped configuration file, what Waymark writes itself, and every configuration example in the documentation passes', () => {
  const parse = (text: string) => JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
  for (const file of readdirSync('config').filter(name => name.endsWith('.json') && name !== 'local.json')) assert.deepEqual(checkSettings(file, parse(readFileSync(join('config', file), 'utf8')), 'config'), []);
  for (const mode of ['server', 'desktop'] as const) assert.equal(loadConfig(mode, { local: 'absent.json', quiet: true }).configProvenance?.problems, undefined, mode);
  const { capabilities } = parse(readFileSync('config/default.json', 'utf8'));
  assert.deepEqual(said({ ...taskDefaults, uiLanguage: 'en', capabilities, tasks: { closeTabsOnEnd: true }, browser: { ambientMouse: { enabled: true }, typing: { tier: 'slow' } } }, 'settings'), [], 'POST /api/settings');

  const files = ['README.md', 'README.zh-CN.md', ...['docs', 'examples'].flatMap(folder => (readdirSync(folder, { recursive: true }) as string[]).map(name => join(folder, name)).filter(name => /\.(?:md|json)$/.test(name)))];
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const blocks = file.endsWith('.json') ? [text] : [...text.matchAll(/```jsonc?\r?\n([\s\S]*?)```/g)].map(match => match[1]);
    for (const block of blocks) {
      let value: Record<string, unknown>;
      try { value = parse(block); } catch { continue; }
      // A configuration example is one whose first level is made of settings groups; tool calls and results are not.
      const groups = value && typeof value === 'object' ? Object.keys(value).filter(key => typeof (SETTINGS_SCHEMA.fields[key] ?? 'value') === 'object') : [];
      if (!groups.length || groups.length < Object.keys(value).length / 2) continue;
      checked++;
      const problems = [checkSettings(file, value, 'config'), checkSettings(file, value, 'settings')].sort((a, b) => a.length - b.length)[0];
      assert.deepEqual(problems.map(item => item.message), []);
    }
  }
  assert(checked >= 10, `${checked} examples checked`);
});
