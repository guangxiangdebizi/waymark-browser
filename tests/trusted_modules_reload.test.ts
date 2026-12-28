import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { followTrustedModules } from '../src/core/liveSettings.js';
import { accessServer } from './fixtures/accessServer.js';
import { removeDir } from './fixtures/removeDir.js';

// Z7: a hash written into the settings file while Waymark runs was not trusted before a restart, and one taken out went on
// being trusted. The check of the code against the hash is the same as before.

const base = { name: 'nightly', enabled: false, time: '09:00', timezone: 'UTC', days: [1] };

test('a workflow module is trusted from the moment its hash is in the settings file, and no longer than it stays there', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-trust-')), s = await accessServer();
  t.after(async () => { await s.close(); removeDir(dir); });
  const write = (code: string) => { writeFileSync(join(dir, 'nightly.mjs'), code); writeFileSync(join(dir, 'nightly.json'), JSON.stringify({ id: 'nightly', version: '1.0.0', module: './nightly.mjs' })); };
  write('export async function run() { return { summary: "ran" }; }');
  s.config.ecosystem = { ...s.config.ecosystem, pluginsDir: dir };
  const file = s.config.settingsFile, saved = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  const trust = (hashes: unknown) => writeFileSync(file, JSON.stringify({ ...saved(), ecosystem: { trustedModules: hashes } }));
  const plan = () => s.send('/api/schedules', { body: { ...base, module: 'nightly' } });
  const listed = async () => (await s.send('/api/schedules')).body.modules.find((module: { id: string }) => module.id === 'nightly').trusted;

  const refused = await plan();
  assert.deepEqual([refused.status, refused.body.code, refused.body.reason, await listed()], [403, 'ACTION_DENIED', 'CODE_NOT_TRUSTED', false]);
  const { sha256 } = refused.body;

  trust([sha256]);
  const taken = await plan();
  assert.equal(taken.status, 200, taken.text);
  assert.equal(await listed(), true);
  const run = async () => {
    const started = await s.send(`/api/schedules/${taken.body.id}/run`, { body: {} });
    if (started.status !== 200) return started.body;
    for (;;) { const { body } = await s.send(`/api/schedules/${taken.body.id}/runs/${started.body.run}`); if (body.status !== 'running') return body; await new Promise(done => setTimeout(done, 20)); }
  };
  assert.deepEqual([(await run()).summary], ['ran']);

  // A file somebody is still writing changes nothing; another setting saved in it changes nothing either.
  writeFileSync(file, '{"ecosystem": {"trusted');
  assert.equal(await listed(), true);
  writeFileSync(file, JSON.stringify({ showWorking: false, ecosystem: { trustedModules: [sha256] } }));
  assert.equal(await listed(), true);

  // The code changed: the hash that is trusted is not its hash any more.
  write('export async function run() { return { summary: "other code" }; }');
  assert.deepEqual([await listed(), (await run()).code], [false, 'CODE_NOT_TRUSTED']);
  write('export async function run() { return { summary: "ran" }; }');
  assert.equal(await listed(), true);

  // Taken out: the plan stays, and its next run is refused before any of the code runs.
  trust(['not a hash', sha256.slice(1)]);
  assert.deepEqual([await listed(), (await run()).code], [false, 'CODE_NOT_TRUSTED']);
  
  const told = await s.audit.read('', event => event.action === 'settings.reloaded');
  assert.deepEqual(told.map(event => event.detail), [{ setting: 'ecosystem.trustedModules', added: 1, removed: 0 }, { setting: 'ecosystem.trustedModules', added: 0, removed: 1 }]);
});

test('the last file with a list decides, as at a start; a file that appears later counts from then on', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-trust-files-')); t.after(() => removeDir(dir));
  const [a, b, c] = ['a', 'b', 'c'].map(letter => letter.repeat(64)), form = join(dir, 'config.json'), settingsFile = join(dir, 'settings.json');
  const put = (file: string, hashes?: string[]) => writeFileSync(file, JSON.stringify(hashes ? { ecosystem: { trustedModules: hashes } } : { theme: 'dark' }));
  put(form, [a]);
  const config = { settingsFile, ecosystem: { trustedModules: [a], pluginsDir: 'kept' }, configProvenance: { sources: [form], local: '', localFound: false, settingsFile, settingsFound: false } };
  const changes: string[][] = [], trusted = followTrustedModules(config, now => changes.push(now));
  assert.deepEqual(trusted(), [a]);
  put(form, [a, b]);
  assert.deepEqual(trusted(), [a, b]);
  put(settingsFile);
  assert.deepEqual(trusted(), [a, b]);
  put(settingsFile, [c, 'x'.repeat(64)]);
  assert.deepEqual(trusted(), [c]);
  put(settingsFile, []);
  assert.deepEqual(trusted(), []);
  assert.deepEqual(changes, [[a, b], [c], []]);
  assert.equal(config.ecosystem.pluginsDir, 'kept');
});
