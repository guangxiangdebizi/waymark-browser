import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// A menu that opens its page when the pointer comes onto it (#474). The pointer had its effect, and the act said that its
// target could not be found.
let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness(({ url }) => ({ html: url.startsWith('/menu')
    ? `<title>menu</title><body style="margin:0"><button id="go" style="position:absolute;left:300px;top:200px;width:400px;height:260px" onmouseover="location.href = '/next'">Products</button></body>`
    : '<title>next</title><body><h1>Products</h1></body>' }));
});
after(async () => { await h.close(); });

type Told = Error & { code?: string; data?: Record<string, unknown> };
const caught = (work: Promise<unknown>): Promise<Told> => work.then(value => { throw new Error(`No error: ${JSON.stringify(value)}`); }, error => error);
const targets = async (id: number): Promise<object[]> => {
  const { refs } = await h.runtime.snapshot(id) as { refs: Record<string, { name: string }> };
  return [{ selector: '#go' }, { ref: Object.keys(refs).find(ref => refs[ref].name === 'Products') }];
};

test('a hover that takes the page elsewhere has done its work', { timeout: 60_000 }, async () => {
  for (const which of [0, 1]) for (let round = 0; round < 3; round++) {
    const { id, page } = await h.open('/menu'), target = (await targets(id))[which];
    const reply = await h.runtime.act({ page: id, kind: 'hover', ...target } as never) as { ok: boolean; after: { url: string }; outcome?: string };
    assert.equal(reply.ok, true);
    await page.waitForURL('**/next');
    assert.match(reply.after.url, /\/next$/, JSON.stringify(target));
    assert.equal(reply.outcome, 'observed');
    await h.runtime.tabs('close', id);
  }
});

test('a click whose page leaves under the pointer says so, and that nothing was pressed', { timeout: 60_000 }, async () => {
  for (const which of [0, 1]) for (let round = 0; round < 3; round++) {
    const { id } = await h.open('/menu'), target = (await targets(id))[which];
    const error = await caught(h.runtime.act({ page: id, kind: 'click', ...target } as never));
    assert.equal(error.code, 'TARGET_DRIFT', error.message);
    assert.match(error.message, /went on to .*\/next.*not clicked/);
    assert.deepEqual([error.data?.reason, error.data?.outcome], ['navigated', 'observed']);
    await h.runtime.tabs('close', id);
  }
});
