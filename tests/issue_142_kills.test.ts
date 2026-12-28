import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { browsersOf, keepersOf, noChromium, side, site, sleep, slow, until } from './fixtures/handover/rig.js';
import { removeDir } from './fixtures/removeDir.js';

/** Windows takes seconds to start a process and to list them all while several browsers start. */
const PATIENCE = slow ? 3 : 1;
const live = { skip: noChromium, timeout: 120_000 * PATIENCE, concurrency: slow ? 2 : 4 };
const RECORD = 'engine-chromium/waymark-browser-handover.json';

async function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'wm-kill-'));
  t.after(async () => {
    for (const pid of [...browsersOf(root), ...keepersOf(root)]) process.kill(pid, 'SIGKILL');
    await sleep(200);
    removeDir(root);
  });
  return { root, url: (await site(t, () => '<title>Kept</title>')).url };
}
/** Nothing is left: no browser, no keeper, no record that would send the next Waymark after either. */
async function nothingLeft(root: string, ms = 12_000 * PATIENCE) {
  await until('the browser is gone', () => !browsersOf(root).length, ms);
  await until('the keeper is gone', () => !keepersOf(root).length, 5000 * PATIENCE);
  assert.equal(existsSync(join(root, RECORD)), false);
}

test('#142 (d): a kill after rebinding the bridge leaves no keeper or browser', live, async t => {
  const { root, url } = await folder(t);
  await side('leave', root, 'off', 'bridge-bound', String(20 * PATIENCE), url);
  assert.equal(browsersOf(root).length, 1);
  const { lines } = await side('take', root, 'off', 'bridge-bound');
  assert.deepEqual(lines, []);
  await nothingLeft(root);
});

for (const persona of ['off', 'on']) {
  test(`#142: whoever is killed while a browser is left (persona ${persona}), the browser does not stay behind`, live, async t => {
    // `+n`: n ms into it, while the keeper starts and the pages come to a standstill. `disconnected` and later: only the keeper is left.
    await Promise.all(['+30', '+150', '+300', '+600', 'written', 'unwatched', 'disconnected', 'none'].map(step => t.test(`the leaving Waymark, ${step}`, async t => {
      const { root, url } = await folder(t);
      const { lines } = await side('leave', root, persona, step, String(2 * PATIENCE), url);
      assert.match(lines[0], /^browser \d+$/);
      await nothingLeft(root);
    })));
  });

  test(`#142: the keeper is killed (persona ${persona}): the browser ends with it, and the next Waymark says so`, live, async t => {
    const { root, url } = await folder(t);
    const { proc, ended } = await side('leave', root, persona, 'stays', '30', url);
    proc.kill('SIGKILL');
    await ended;
    assert.equal(browsersOf(root).length, 1, 'the browser outlives the Waymark that left it');
    for (const pid of keepersOf(root)) process.kill(pid, 'SIGKILL');
    await until('the browser is gone', () => !browsersOf(root).length);
    const { lines } = await side('take', root, persona, 'none');
    assert.deepEqual(JSON.parse(lines[0]), { profile: 'default', engine: 'chromium', result: 'restarted', reason: 'the browser is no longer running' });
    await nothingLeft(root);
  });

  test(`#142: the next Waymark is killed while it takes the browser over (persona ${persona})`, live, async t => {
    await Promise.all(['before claim', 'after claim', 'attached', 'before yield', 'after yield', 'before release', 'after release', 'before done', 'after done', 'end', 'none'].map(step => t.test(step, async t => {
      const { root, url } = await folder(t);
      await side('leave', root, persona, 'none', String((step === 'before claim' ? 3 : 20) * PATIENCE), url);
      assert.equal(browsersOf(root).length, 1);
      const { lines } = await side('take', root, persona, step);
      if (step === 'none' || step === 'end') {
        assert.equal(JSON.parse(lines[0]).result, 'handed_over', lines[0]);
        assert.match(lines[1], persona === 'on' ? /^Asia\/Tokyo Kept$/ : / Kept$/);
      } else assert.deepEqual(lines, [], 'it was killed at that step');
      await nothingLeft(root);
    })));
  });
}
