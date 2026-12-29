import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { UiConfigStore } from '../src/core/uiConfig.js';
import { UiBehaviorTracker } from '../src/insights/UiBehavior.js';
import { removeDir } from './fixtures/removeDir.js';

test('guidance survives a change of device, a restart and an upgrade; it is local, optional and erasable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-guidance-'));
  t.after(() => removeDir(dir));
  let now = Date.UTC(2026, 11, 1);
  const track = () => new UiBehaviorTracker(dir, () => now);
  let local = track();
  const route = { type: 'console_route', target: 'schedules' };
  const visit = (release = '0.41.0') => local.visit(route, release)!;
  assert.equal(local.visit({ ...route, url: 'secret' }, '0.41.0'), undefined);
  assert.equal(visit().stage, 'new');
  now += 86400000;
  assert.equal(visit().stage, 'familiar');
  await local.flush();
  assert.ok(!readFileSync(join(dir, 'ui-behavior.jsonl'), 'utf8').includes('secret'));
  local = track();
  const before = new Date(now).toISOString();
  now += 3 * 86400000;
  assert.deepEqual(visit('0.42.0'), { stage: 'settled', visits: 2, days: 2, awaySince: before, news: '0.42' });
  assert.equal(visit('0.42.0').awaySince, undefined);
  assert.equal(visit('0.42.1').news, undefined);
  assert.equal(visit('0.41.0').news, undefined);
  local.clear();
  assert.equal(visit().stage, 'new');
  await local.flush();
});

test('guidance is independent of the display preset and persists across restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-guidance-'));
  t.after(() => removeDir(dir));
  const store = () => new UiConfigStore(join(dir, 'settings.json'));
  assert.equal(store().get().guidance, 'auto');
  for (const guidance of ['always', 'never', 'auto']) {
    store().update({ guidance });
    assert.equal(store().update({ preset: 'pro' }).guidance, guidance);
    assert.equal(store().get().guidance, guidance);
  }
  assert.throws(() => store().update({ guidance: 'invalid' }, true));
});
