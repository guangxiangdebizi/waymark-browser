import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { adoptEnvironment, INSTANCE_ENVIRONMENT, START_ENVIRONMENT } from '../src/core/instanceEnvironment.js';
import { secretStoreAt } from '../src/core/secrets/instance.js';
import { removeDir } from './fixtures/removeDir.js';

const filesUnder = (folder: string, wanted: RegExp) => readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => wanted.test(name)).map(name => join(folder, name));

// Issue #208: a setting that lives only in the environment of a process is lost when another process takes over.
function workspace(t: test.TestContext, environment?: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'wm-environment-'));
  const before = { ...process.env };
  t.after(() => {
    adoptEnvironment(undefined);
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
    removeDir(root);
  });
  for (const name of INSTANCE_ENVIRONMENT) { delete process.env[`WAYMARK_${name}`]; delete process.env[`AGENT_BROWSER_${name}`]; }
  mkdirSync(join(root, 'data'));
  const form = join(root, 'config.json');
  writeFileSync(form, JSON.stringify({ settingsFile: join(root, 'data', 'settings.json'), environment }));
  return { root, load: () => loadConfig('server', { defaults: resolve('config/default.json'), form, local: join(root, 'none.json'), quiet: true }) };
}

test('what the configuration names under environment holds at every start, and a variable that is set wins', t => {
  const w = workspace(t, { KEY_BACKEND: 'file', HEADLESS: '1', PYTHON: 'C:/py/python.exe' });
  process.env.WAYMARK_PYTHON = 'C:/other/python.exe';
  const config = w.load();
  assert.equal(config.browser.headless, true, 'read by the loader itself');
  assert.equal(config.challenge.pythonCommand, 'C:/other/python.exe');
  const store = secretStoreAt(join(w.root, 'data', 'secrets'));
  store.write(join(w.root, 'data', 'x.enc'), 'settings', 'a password');
  assert.equal(store.health().backend, 'file', 'read later, by the secret store');
  assert.deepEqual(config.configProvenance?.problems ?? [], []);
});

test('a configuration loaded afterwards does not inherit it', t => {
  workspace(t, { SAFETY_MODE: 'off' }).load();
  assert.equal(process.env.WAYMARK_SAFETY_MODE, 'off');
  workspace(t).load();
  assert.equal(process.env.WAYMARK_SAFETY_MODE, undefined);
});

test('an unknown name is reported and not set; a value that is no text stops the start', t => {
  const unknown = workspace(t, { KEY_BACKENT: 'file', PORT: '1', NODE_OPTIONS: '--inspect' }), config = unknown.load();
  assert.deepEqual(config.configProvenance?.problems?.map(({ path }) => path), ['environment.KEY_BACKENT', 'environment.PORT', 'environment.NODE_OPTIONS']);
  assert.equal(process.env.WAYMARK_PORT, undefined);
  assert.notEqual(process.env.NODE_OPTIONS, '--inspect');
  assert.throws(() => workspace(t, { HEADLESS: true }).load(), /environment\.HEADLESS: expected text/);
});

test('every environment variable the source reads is either of the instance or of one start', () => {
  const known = new Set([...INSTANCE_ENVIRONMENT, ...START_ENVIRONMENT]), found = new Map<string, string>();
  assert.equal(known.size, INSTANCE_ENVIRONMENT.length + START_ENVIRONMENT.length, 'in one list only');
  for (const file of [...filesUnder('src', /\.ts$/), ...filesUnder('python', /\.py$/)]) {
    const text = readFileSync(file, 'utf8');
    for (const [, name] of text.matchAll(/\b(?:env|envMap|environ)(?:\.get\(["']|\[["']|\.)WAYMARK_([A-Z][A-Z0-9_]*)/g)) found.set(name, file);
    if (file.endsWith('.ts')) for (const [, name] of text.matchAll(/\benv\('([A-Z_]+)'\)/g)) found.set(name, file);
  }
  assert.ok(found.size > 15, 'the search still finds them');
  assert.deepEqual([...found].filter(([name]) => !known.has(name)), [], 'Name it in src/core/instanceEnvironment.json: "instance" survives an upgrade, "start" does not.');
});
