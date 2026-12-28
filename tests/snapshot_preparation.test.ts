import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { selectors, type Page } from 'playwright-core';
import { perceptionHarness, refOf } from './fixtures/perception.js';

// Observe Playwright installing its selector engines, not just Waymark requesting it.
// Reading the marks with evaluate does not itself make a locator.
const marker = `(() => {
  performance.mark('selectors');
  return { query() { return null }, queryAll() { return [] } };
})()`;
const marks = (page: Page) => page.evaluate(() => performance.getEntriesByType('mark').map(mark => mark.name));

async function expectPrepared(page: Page) {
  const end = Date.now() + 3000;
  while (Date.now() < end && !(await marks(page)).includes('selectors')) await delay(20);
  assert.deepEqual(await marks(page), ['first script', 'selectors']);
}

test('a fresh document prepares its first snapshot once, after the first script and before the first question', async t => {
  const h = await perceptionHarness({
    '/start': '<title>Start</title>',
    '/items': '<script>performance.mark("first script")</script><button>Order</button>'
  });
  t.after(() => h.close());
  const { page, id } = await h.open('/start');
  await selectors.register('measurestart', marker, { contentScript: true });
  await h.runtime.navigateAction(id, 'url', h.base + '/items');
  await expectPrepared(page);
  await page.evaluate(() => { document.querySelector('button')!.textContent = 'Revised order'; });
  const first = await h.runtime.snapshot(id);
  assert.equal(refOf(first.text, /"Revised order"/), 'e1', 'preparation neither captures nor numbers the controls');
  assert.deepEqual(await marks(page), ['first script', 'selectors']);
  await h.runtime.navigateAction(id, 'reload');
  await expectPrepared(page);
  const second = await h.runtime.snapshot(id);
  assert.notEqual(refOf(second.text, /"Order"/), 'e1');
  await page.goto(h.base + '/items');
  assert.deepEqual(await marks(page), ['first script'], 'a navigation outside Waymark does not prepare selectors');
  const opened = await h.open('/items');
  await expectPrepared(opened.page);
});

test('an outstanding async first script delays only preparation, never the navigation reply', { timeout: 30000 }, async t => {
  const h = await perceptionHarness({
    '/start': '<title>Start</title>',
    '/items': '<script async src="/first.js"></script><button>Order</button>'
  });
  const script = Promise.withResolvers<void>();
  t.after(async () => { script.resolve(); await h.close(); });
  const { page, id } = await h.open('/start');
  await selectors.register('measureasync', marker, { contentScript: true });
  await page.route('**/first.js', async route => {
    await script.promise;
    await route.fulfill({ contentType: 'text/javascript', body: 'performance.mark("first script")' });
  });
  const result = await h.runtime.navigateAction(id, 'url', h.base + '/items') as { readyState: string };
  assert.equal(result.readyState, 'interactive');
  assert.deepEqual(await marks(page), []);
  script.resolve();
  await expectPrepared(page);
});
