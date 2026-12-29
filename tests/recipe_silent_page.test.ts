import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { RuntimeCollectPage } from '../src/ecosystem/collect/page.js';
import { RecipeJournal } from '../src/ecosystem/recipes/journal.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { runtimeDriver } from '../src/ecosystem/recipes/runtimeDriver.js';
import { installed, netRuntime } from './fixtures/netRuntime.js';
import { removeDir } from './fixtures/removeDir.js';

// A page may stop answering while a run looks at it: its script never ends, or it goes on to an address that takes the
// request and says nothing. No question to such a page has an end of its own, and the run that asked one never had one either.
const PAGES: Record<string, string> = { busy: 'for (;;);', 'goes-on': 'location.href = "/silent"' };

async function site(t: TestContext) {
  const server = createServer((req, res) => {
    const script = PAGES[req.url!.slice(1)];
    if (script === undefined) return;
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>${req.url}</title><p>Prices of today</p><script>setTimeout(() => { ${script} }, 700)</script>`);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const timed = async <T>(work: Promise<T>, atMost: number) => {
  const from = Date.now(), late = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`still going after ${atMost} ms`)), atMost).unref(); });
  return { value: await Promise.race([work, late]), ms: Date.now() - from };
};

test('a run ends with its time on a page that stops answering, and the next one starts', { timeout: 180_000, skip: !installed.length }, async t => {
  const origin = await site(t), { runtime } = await netRuntime(t), dir = mkdtempSync(join(tmpdir(), 'wm-silent-'));
  t.after(() => removeDir(dir));
  const runner = new RecipeRunner(new RecipeJournal(join(dir, 'runs')), runtimeDriver(runtime), () => undefined);
  const recipe = (path: string, step: object, budgetMs: number) => parseManifest({ kind: 'automation', id: `test.${path}`, version: '1.0.0', description: 'Waits for a price.', automation: { format: 'recipe', effects: 'read', recipe: {
    origins: [origin], inputs: { type: 'object', properties: {} }, phases: [{ name: 'read', effect: 'read', budgetMs, steps: [{ kind: 'navigate', url: `${origin}/${path}` }, { kind: 'wait', ms: 1200 }, step] }] } } }, 'test');
  const start = (manifest: ReturnType<typeof recipe>, more: object = {}) => runner.run({ manifest, hash: 'h', inputs: {}, profile: 'anon', trigger: 'manual', by: 'test', ...more });
  const steps = { look: { kind: 'waitUntil', until: { exists: { text: 'Never there' } }, timeoutMs: 1000 }, list: { kind: 'read', target: { text: 'Prices of today' }, property: 'text', into: 'price' } };
  for (const [path, step] of [['busy', steps.look], ['goes-on', steps.list]] as const) await t.test(path, async () => {
    const manifest = recipe(path, step, 4000);
    for (const time of ['first', 'next']) {
      const { value: run, ms } = await timed(start(manifest), 25_000);
      t.diagnostic(`${path}, ${time}: ${run.status} after ${ms} ms, ${run.error?.message}`);
      assert.equal(run.status, 'failed', run.error?.message);
      assert.match(run.error!.message, /has not answered for \d+ s|still waiting for http\S+silent|used up its budget/);
    }
  });
  await t.test('a stop ends it at once', async () => {
    let id = '';
    const run = start(recipe('busy', steps.list, 60_000), { onChange: (record: { id: string }) => { id = record.id; } });
    await new Promise(done => setTimeout(done, 3500));
    assert.equal(runner.stop(id), true);
    const { value, ms } = await timed(run, 8000);
    assert.equal(value.status, 'stopped');
    assert.match(value.error!.message, /stopped by hand/);
    assert.ok(ms < 4000, `${ms} ms`);
  });
});

test('a look of the collector ends on a page that stops answering, and with its run', { timeout: 180_000, skip: !installed.length }, async t => {
  const origin = await site(t), { runtime, open } = await netRuntime(t), broker = { recheck: async () => undefined, command: async () => undefined };
  const look = async (path: string, more: object = {}) => {
    const page = new RuntimeCollectPage(runtime, broker as never, await open('about:blank'), true);
    return await page.look({ url: `${origin}/${path}`, places: [{ place: { state: 'prices' }, fields: {} }], refusals: [], timeoutMs: 6000, enough: () => false, ...more } as never);
  };
  await assert.rejects(timed(look('goes-on'), 15_000), /still waiting for http\S+silent/);
  await assert.rejects(timed(look('busy'), 25_000), /has not answered for 15 s/);
  const run = new AbortController(), began = Date.now();
  setTimeout(() => run.abort(), 2500);
  await assert.rejects(timed(look('busy', { signal: run.signal, timeoutMs: 45_000 }), 15_000), { code: 'USER_ABORTED' });
  assert.ok(Date.now() - began < 8000);
});
