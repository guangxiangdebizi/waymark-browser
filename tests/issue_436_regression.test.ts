import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

// A snapshot lists the controls of the page and of its frames together. Who then names one instead of using its ref was
// told that there is none, which reads as "the page has changed" (#436).
const FORM = '<body><input aria-label="Amount"><button onclick="document.title = \'ordered\'">Place order</button></body>';
const frame = (site: string, path: string) => `<iframe style="width:300px;height:100px" src="${site}${path}"></iframe>`;
let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({
    '/shop': `<body><h1>Checkout</h1><button>Help</button>${frame('OTHER_SITE', '/form')}</body>`, '/form': FORM,
    '/two': `<body>${frame('OTHER_SITE', '/form')}${frame('', '/form')}</body>`,
    '/hidden': `<body><div style="display:none">${frame('', '/form')}</div><button>Help</button></body>`
  });
});
after(async () => { await h.close(); });

type Told = Error & { code?: string; data?: { elsewhere?: Array<{ frame: number; found: number; ref?: string }> } };
/** A page counts as opened when its own document is there; the forms in its frames come after it. */
const opened = async (path: string) => {
  const tab = await h.open(path);
  for (const at of tab.page.frames().slice(1)) await at.getByRole('button', { includeHidden: true }).waitFor({ state: 'attached' });
  return tab;
};
const refused = (id: number, input: Record<string, unknown>): Promise<Told> => h.runtime.act({ page: id, kind: 'click', ...input } as never).then(value => { throw new Error(`Done: ${JSON.stringify(value)}`); }, error => error);

test('#436 what is in a frame is said to be there, with the ref the snapshot gave', { timeout: 60_000 }, async () => {
  const { id, page } = await opened('/shop'), ref = refOf((await h.runtime.snapshot(id)).text, /"Place order"/);
  for (const query of [{ find: { role: 'button', name: 'Place order' } }, { text: 'Place order' }, { selector: 'button[onclick]' }]) {
    const error = await refused(id, query);
    assert.equal(error.code, 'TARGET_NOT_FOUND');
    assert.match(error.message, new RegExp(`in the page itself\\. It is in frame 1: add "frame": 1, or use its ref ${ref}\\.`));
    assert.deepEqual(error.data?.elsewhere, [{ frame: 1, found: 1, ref }]);
  }
  assert.equal(await page.frames()[1].title(), '', 'nothing in the frame was clicked');
  assert.match((await refused(id, { text: 'Help', frame: 1 })).message, /It is in the page itself: leave out "frame"/);
  const nowhere = await refused(id, { text: 'Cancel order' });
  assert.match(nowhere.message, /^No visible element matched \{"text":"Cancel order"\}\.$/);
  assert.equal(nowhere.data?.elsewhere, undefined);
  await h.runtime.act({ page: id, kind: 'click', text: 'Place order', frame: 1 } as never);
  assert.equal(await page.frames()[1].title(), 'ordered', 'the call that the error names works');
});

test('#436 several frames are named, and one that nobody sees is not', { timeout: 60_000 }, async () => {
  const two = await opened('/two'), several = await refused(two.id, { text: 'Place order' });
  assert.match(several.message, /It is in frame 1 and in frame 2: say which one with "frame"/);
  const hidden = await opened('/hidden');
  assert.doesNotMatch((await refused(hidden.id, { text: 'Place order' })).message, /frame/);
});

test('a frame that comes while a look asks for it is in that look', { timeout: 60_000 }, async t => {
  let otherSite = '';
  const site = await perceptionHarness(({ url }) => url === '/form' ? { html: FORM, delayMs: 300 } : { html: `<body><button>Help</button>${frame(url === '/far' ? otherSite : '', '/form')}</body>` });
  ({ otherSite } = site);
  t.after(() => site.close());
  // A frame of another site changes its process on the way.
  for (const path of ['/near', '/far']) {
    const { id } = await site.open(path), asked = Date.now(), { text, note } = await site.runtime.snapshot(id), took = Date.now() - asked;
    // A computer may be too slow for it. Then the frame has had its second, and the reply names it.
    if (took < 1000 || !/Frame 1 did not answer/.test(note ?? '')) assert.match(text, /"Place order"/, `${path} after ${took} ms: ${note}`);
  }
});
