import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { loadConfig } from '../src/config.js';
import { settingsProvenance } from '../src/core/settingsProvenance.js';
import { removeDir } from './fixtures/removeDir.js';

// Issue #55: which settings files were read, in which order, which profile names a later file shadows, and the one
// file `profiles --configure` writes. Paths and names only, never values.
const REPO = process.cwd();
const DEFAULTS = resolve('config/default.json');
const SECRET = 'label-value-never-reported';

function workspace(t: test.TestContext, settingsFile: string) {
  const root = mkdtempSync(join(tmpdir(), 'wm-settings-provenance-'));
  process.chdir(root);
  t.after(() => { process.chdir(REPO); removeDir(root); });
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'form.json'), JSON.stringify({ settingsFile }));
  const write = (file: string, profiles: Record<string, unknown>) => { mkdirSync(join(root, file, '..'), { recursive: true }); writeFileSync(join(root, file), JSON.stringify({ profiles })); };
  const load = (mode: 'server' | 'desktop') => loadConfig(mode, { defaults: DEFAULTS, form: join(root, 'form.json'), local: join(root, 'absent-local.json'), quiet: true });
  return { root, write, load, at: (file: string) => resolve(root, file) };
}

function runtimeFor(config: ReturnType<typeof loadConfig>) {
  return { config, assertNotPaused() {}, updatingProfiles: new Set(), openingProfiles: new Map(), profileContexts: new Map(), pages: new Map() } as unknown as RuntimeState;
}

test('desktop with both files: a shared name uses the desktop entry, fallback-only names stay, the shadowing is named', t => {
  const w = workspace(t, './data/electron-settings.json');
  w.write('data/settings.json', { shared: { label: SECRET }, research: { geo: 'US' } });
  w.write('data/electron-settings.json', { shared: { label: 'desktop' }, desk: { geo: 'JP' } });
  const config = w.load('desktop');
  assert.equal(config.profiles?.shared?.label, 'desktop', 'the later (desktop) file replaces the shared entry');
  assert.equal(config.profiles?.research?.geo, 'US', 'fallback-only profiles remain available');
  assert.equal(config.profiles?.desk?.geo, 'JP');
  const provenance = settingsProvenance(config);
  assert.deepEqual(provenance.layers.map(layer => [layer.file, layer.profiles]), [
    [w.at('data/settings.json'), ['shared', 'research']],
    [w.at('data/electron-settings.json'), ['shared', 'desk']]
  ]);
  assert.deepEqual(provenance.shadowed, [{ profile: 'shared', file: w.at('data/settings.json'), by: w.at('data/electron-settings.json') }]);
  assert.deepEqual([provenance.writeTarget, provenance.writeTargetExists], [w.at('data/electron-settings.json'), true]);
  assert.ok(!JSON.stringify(provenance).includes(SECRET), 'no settings value is reported');
});

test('desktop with only the fallback: the next write goes to the desktop file, and the fallback is left alone', async t => {
  const w = workspace(t, './data/electron-settings.json');
  w.write('data/settings.json', { research: { label: SECRET, geo: 'US' } });
  const fallbackBytes = readFileSync(w.at('data/settings.json'));
  const config = w.load('desktop');
  const before = settingsProvenance(config);
  assert.deepEqual(before.layers.map(layer => layer.file), [w.at('data/settings.json')]);
  assert.deepEqual([before.writeTarget, before.writeTargetExists, before.shadowed], [w.at('data/electron-settings.json'), false, []]);
  const result = await updateProfile(runtimeFor(config), 'research', { color: '#123456' });
  assert.equal(result.settingsFile, before.writeTarget, 'configure reports the file it wrote');
  assert.ok(readFileSync(w.at('data/settings.json')).equals(fallbackBytes), 'writes stay single-target');
  assert.equal(JSON.parse(readFileSync(w.at('data/electron-settings.json'), 'utf8')).profiles.research.color, '#123456');
  // The startup layers are what was read; the new file shadows the fallback entry from the next start on.
  const next = settingsProvenance(w.load('desktop'));
  assert.deepEqual(next.shadowed, [{ profile: 'research', file: w.at('data/settings.json'), by: w.at('data/electron-settings.json') }]);
});

test('a custom settingsFile and server mode read and write one file; the desktop fallback is not involved', t => {
  const w = workspace(t, './custom/mine.json');
  w.write('data/settings.json', { ignored: { geo: 'US' } });
  w.write('custom/mine.json', { mine: { geo: 'SG' } });
  for (const mode of ['desktop', 'server'] as const) {
    const config = w.load(mode);
    assert.equal(config.profiles?.ignored, undefined, `${mode}: the fallback applies only with the default desktop settingsFile`);
    const provenance = settingsProvenance(config);
    assert.deepEqual(provenance.layers.map(layer => [layer.file, layer.profiles]), [[w.at('custom/mine.json'), ['mine']]]);
    assert.deepEqual([provenance.writeTarget, provenance.writeTargetExists, provenance.shadowed], [w.at('custom/mine.json'), true, []]);
  }
  const server = workspace(t, './data/settings.json');
  server.write('data/settings.json', { only: { geo: 'DE' } });
  const provenance = settingsProvenance(server.load('server'));
  assert.deepEqual([provenance.layers.map(layer => layer.file), provenance.writeTarget], [[server.at('data/settings.json')], server.at('data/settings.json')]);
  assert.equal(existsSync(server.at('data/electron-settings.json')), false);
});
