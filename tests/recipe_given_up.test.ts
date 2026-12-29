import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { RecipeJournal } from '../src/ecosystem/recipes/journal.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { removeDir } from './fixtures/removeDir.js';

// What the browser is asked should always be answered in the end. When it is not, a stop is still a stop.
const SITE = 'https://shop.example';
const manifest = parseManifest({ kind: 'automation', id: 'test.read', version: '1.0.0', description: 'Reads.', automation: { format: 'recipe', effects: 'read', recipe: { origins: [SITE], inputs: { type: 'object', properties: {} },
  phases: [{ name: 'read', effect: 'read', budgetMs: 600_000, steps: [{ kind: 'navigate', url: `${SITE}/` }, { kind: 'navigate', url: `${SITE}/next` }] }] } } }, 'test');

test('a run that was stopped is over although the browser never answers, and the same work can begin again', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-given-up-')), asked: string[] = [];
  t.after(() => removeDir(dir));
  let hangs = true, late: () => void = () => undefined;
  const page = { url: async () => `${SITE}/`, screenshot: async () => undefined, navigate: async (url: string) => {
    asked.push(url);
    if (hangs) await new Promise<void>(resolve => { late = resolve; });
    return { url, status: 200 };
  } };
  const runner = new RecipeRunner(new RecipeJournal(join(dir, 'runs')), { hold: () => () => undefined, open: async () => page as never }, () => undefined);
  let id = '';
  const start = () => runner.run({ manifest, hash: 'h', inputs: {}, profile: 'default', trigger: 'schedule', by: 'test', schedule: 's', onChange: record => { id = record.id; } });
  const first = start();
  while (!asked.length) await new Promise(done => setImmediate(done));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(runner.stop(id), true);
  t.mock.timers.tick(15_000);
  const ended = await Promise.race([first, new Promise<undefined>(done => { let n = 0; const wait = () => { if (++n > 2000) done(undefined); else setImmediate(wait); }; wait(); })]);
  t.mock.timers.reset();
  assert.equal(ended?.status, 'stopped', 'the run is over');
  assert.equal(runner.isRunning(id), false);
  hangs = false;
  assert.equal((await start()).status, 'succeeded');
  // The answer comes after all: the run that nobody waits for goes no further.
  const before = asked.length;
  late();
  await new Promise(done => setTimeout(done, 50));
  assert.equal(asked.length, before);
});
