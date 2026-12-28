import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { readFurniture } from '../src/browser/perception/pageFurniture.js';
import { resolveBrowserExecutable } from '../src/browser/runtimeHelpers.js';
import { planSchema } from '../src/schedules/plan.js';
import { ScheduleStore } from '../src/schedules/store.js';

test('#234 a failure that was looked at stays so on every device, until the schedule has run well and fails anew', () => {
  const store = new ScheduleStore(':memory:');
  let now = Date.parse('2026-12-25T06:00:00Z');
  const id = store.save(planSchema.parse({ name: 'Prices', url: 'https://a.example/x', time: '07:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], enabled: true }), now);
  const run = (status: 'succeeded' | 'failed') => { const claim = store.claim(id, now, true, 60_000)!; store.complete(id, claim.run, { status, message: status }, now + 1000); now += 3_600_000; };
  const seen = () => (store.list()[0] as { seen?: boolean }).seen === true;
  run('failed');
  assert.equal(seen(), false);
  store.see(id, now);
  assert.equal(seen(), true);
  run('failed');
  assert.equal(seen(), true, 'a schedule that keeps failing does not call again');
  run('succeeded');
  run('failed');
  assert.equal(seen(), false);
  assert.throws(() => store.see('nothing', now));
});

test('#233 the lines of menus, headers and skip links are told from what the page says', async t => {
  const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable('auto') });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<a href="#c">Zum Inhalt</a><header><b>Laden</b><nav><a href="/a">Angebote</a></nav></header><div role="search"><button>Suchen</button></div>
    <main id="c"><article><header><h1>Lampe</h1></header><p>12,50 EUR</p></article></main><footer>Impressum</footer>`);
  assert.deepEqual((await readFurniture(page)).sort(), ['Angebote', 'Impressum', 'Laden', 'Suchen', 'Zum Inhalt']);
});
