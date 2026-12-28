import assert from 'node:assert/strict';
import test from 'node:test';
import { PAGE_TEXT_SCRIPT } from '../src/browser/perception/shownFrames.js';
import { perceptionHarness, refOf } from './fixtures/perception.js';

test('a snapshot passes only arguments to the registered capture program and reads its title with its controls', async t => {
  const h = await perceptionHarness({ '/': '<title>Outer</title><button>Save</button><iframe src="/child"></iframe>', '/child': '<button>Edit</button>' });
  t.after(() => h.close());
  const { page, id } = await h.open('/');
  const selectors: string[] = [];
  for (const frame of page.frames()) {
    const locate = frame.locator.bind(frame);
    frame.locator = (selector, options) => { selectors.push(selector); return locate(selector, options); };
  }
  const titles = t.mock.method(page, 'title');
  const snapshot = await h.runtime.snapshot(id);
  assert.equal(snapshot.title, 'Outer');
  assert.notEqual(refOf(snapshot.text, /"Save"/), refOf(snapshot.text, /"Edit"/));
  assert.equal(selectors.some(selector => selector.includes('findClickables')), false);
  assert.equal(titles.mock.callCount(), 0);
});

test('a read requests the title while the text is in flight', async t => {
  const h = await perceptionHarness({ '/': '<title>Outer</title><p>Inventory</p>' });
  t.after(() => h.close());
  const { page, id } = await h.open('/');
  const title = t.mock.method(page, 'title');
  const evaluate = page.evaluate.bind(page);
  let overlap = false;
  page.evaluate = (async (...args: Parameters<typeof evaluate>) => {
    const before = title.mock.callCount(), result = await evaluate(...args);
    if (String(args[0]) === PAGE_TEXT_SCRIPT) overlap = title.mock.callCount() > before;
    return result;
  }) as typeof page.evaluate;
  assert.match((await h.runtime.read(id)).text, /Inventory/);
  assert.equal(overlap, true);
});
