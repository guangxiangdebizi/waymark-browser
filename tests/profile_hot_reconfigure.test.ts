import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { updateProfile } from '../src/browser/session/ProfileUpdate.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import { profileSettings } from '../src/profiles.js';
import { removeDir } from './fixtures/removeDir.js';

test('live profile changes validate before teardown, retain siblings, and roll back a failed session update', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-profile-update-'));
  t.after(() => removeDir(root));
  const settingsFile = join(root, 'settings.json');
  const initial = { profiles: { keep: { label: 'keep' }, change: { label: 'original', proxy: 'system' } }, uiLanguage: 'fr' };
  writeFileSync(settingsFile, JSON.stringify(initial));
  const events: string[] = [];
  const s = {
    config: { ...initial, settingsFile }, assertNotPaused() {}, updatingProfiles: new Set(), openingProfiles: new Map(),
    profileContexts: new Map(), pages: new Map(),
    externalEngines: { closeProfile: async (name: string) => { events.push('close:' + name); } },
    driver: { reconfigureProfile: async (name: string) => {
      const kind = profileSettings(s.config).profiles.get(name)?.proxy?.kind;
      events.push('route:' + kind);
      if (kind === 'direct') throw new Error('fixture session failure');
    } }
  } as unknown as RuntimeState;
  await assert.rejects(updateProfile(s, 'change', { proxy: 'bad://' }));
  await assert.rejects(updateProfile(s, 'change', { userDataDir: 'unexpected' }));
  assert.deepEqual(events, []);
  await assert.rejects(updateProfile(s, 'change', { proxy: 'direct' }), /fixture session failure/);
  assert.deepEqual(events, ['close:change', 'route:direct', 'route:system']);
  assert.equal(profileSettings(s.config).profiles.get('change')?.proxy?.kind, 'system');
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8')), initial);
  await updateProfile(s, 'new', { proxy: 'direct', geo: 'CN' });
  await updateProfile(s, 'change', { color: '#123456' });
  const saved = JSON.parse(readFileSync(settingsFile, 'utf8'));
  assert.deepEqual(saved.profiles.keep, initial.profiles.keep);
  assert.equal(saved.profiles.change.label, 'original');
  assert.equal(saved.profiles.new.geo, 'CN');
  assert.equal(saved.uiLanguage, 'fr');
  assert.equal(events.length, 3);
});
