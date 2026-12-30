import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #478: a frame of another site that hangs has a process of its own, so the page around it goes on. What such a frame
// shows is not known then: nobody may take it for gone, for never there, or for all there is.
const HANGS = `addEventListener('message', () => { for (const end = Date.now() + 25000; Date.now() < end;); });`;
const STUCK = `<title>Stuck</title><body><p>Loading data</p><button>Stop it</button><script>${HANGS}</script></body>`;
const NEAR = '<title>Near</title><body><p>Payment done</p><button>Print</button></body>';
let h: PerceptionHarness, sites = 0;
// Frames of one site share a process, in every tab. Each page gets a site of its own, so that one that hangs is alone.
const hostOf = (n: string) => `<title>Host</title><body><h1>Orders</h1><button>Order</button><iframe src="http://site${n}.localhost:${new URL(h.base).port}/stuck" width="300" height="100"></iframe><iframe src="/near" width="300" height="100"></iframe></body>`;
before(async () => { h = await perceptionHarness(({ url }) => ({ html: url === '/stuck' ? STUCK : url === '/near' ? NEAR : hostOf(url.split('?')[1]) })); });
after(async () => { await h.close(); });

const hang = async (page: Page) => { await page.evaluate("frames[0].postMessage('hang', '*')"); await new Promise(done => setTimeout(done, 150)); };
async function open(stuck = true) {
  const { id, page } = await h.open(`/host?${++sites}`);
  const before = await h.runtime.snapshot(id);
  assert.match(before.text, /"Stop it"/, 'the frame is there and answers');
  if (stuck) await hang(page);
  return { id, page, before };
}
interface Report { note?: string; expect?: { passed: boolean; checks: Array<{ kind: string; passed: boolean; actual?: string }> } }
const check = async (page: number, expect: object) => (await h.runtime.act({ page, kind: 'hover', at: { x: 2, y: 2 }, expect } as never) as unknown as Report).expect!;
// On a busy computer the other one can be late as well.
const NAMED = /[Ff]rame 1(, 2)? did not answer/;

test('a text is not called gone while a frame that may show it says nothing', { timeout: 90_000 }, async () => {
  const { id } = await open(), waited = await h.runtime.wait(id, { kind: 'noText', value: 'Loading data', timeout: 2500 });
  assert.equal(waited.matched, false);
  assert.match(String(waited.note), NAMED);
  const gone = await check(id, { noText: 'Loading data', timeoutMs: 1500 });
  assert.equal(gone.passed, false);
  assert.match(String(gone.checks[0].actual), NAMED);
});

test('the frames that do answer are asked all the same', { timeout: 90_000 }, async () => {
  const { id } = await open();
  assert.equal((await check(id, { text: 'Payment done', timeoutMs: 8000 })).passed, true);
  assert.equal((await h.runtime.wait(id, { kind: 'text', value: 'Payment done', timeout: 8000 })).matched, true);
  assert.equal((await h.runtime.wait(id, { kind: 'selector', value: 'text=Payment done', timeout: 8000 })).matched, true);
  // The one that is well can be late on a busy computer.
  let shown = await check(id, { noText: 'Payment done', timeoutMs: 1500 });
  for (let more = 0; more < 5 && shown.checks[0].actual; more++) shown = await check(id, { noText: 'Payment done', timeoutMs: 1500 });
  assert.deepEqual([shown.passed, shown.checks[0].actual], [false, undefined], 'it is known to be there');
  const missing = await check(id, { text: 'Never said', selector: '#never', timeoutMs: 600 });
  assert.equal(missing.checks.every(({ passed, actual }) => !passed && NAMED.test(actual ?? '')), true, 'it may be in the frame that says nothing');
});

test('every look names the frame it could not ask', { timeout: 120_000 }, async () => {
  const { id } = await open();
  assert.match(String((await h.runtime.read(id)).note), NAMED, 'read');
  assert.match(String((await h.runtime.grepSource(id, 'content')).note), NAMED, 'grep in the text');
  assert.match(String((await h.runtime.grepSource(id, 'ax')).note), NAMED, 'grep in the controls');
  assert.match(String((await h.runtime.diff(id)).note), NAMED, 'diff');
  assert.match(String((await h.runtime.snapshot(id)).note), NAMED, 'snapshot');
  await assert.rejects(h.runtime.act({ page: id, kind: 'click', text: 'Stop it now' } as never), NAMED, 'a target that was not found');
  await assert.rejects(h.runtime.extract(id, { each: 'li', fields: { name: 'b' } }), NAMED, 'items that were not found');
});

test('a frame that stops answering in the middle of a look is named too, and what it held is not called removed', { timeout: 120_000 }, async () => {
  for (const look of ['snapshot', 'since', 'diff', 'read', 'act'] as const) {
    const { id, page, before } = await open(false), frame = page.frames()[1], evaluate = frame.evaluate.bind(frame);
    // It says that it is there, and nothing after that.
    let once = true;
    Object.assign(frame, { evaluate: async (...args: Parameters<typeof evaluate>) => { const said = await evaluate(...args); if (once && args[0] === 'true') { once = false; await hang(page); } return said; } });
    const reply = await (look === 'snapshot' ? h.runtime.snapshot(id) : look === 'since' ? h.runtime.snapshot(id, { since: before.id }) : look === 'diff' ? h.runtime.diff(id) : look === 'read' ? h.runtime.read(id)
      : h.runtime.act({ page: id, kind: 'click', ref: Object.values(before.refs).find(ref => ref.name === 'Order')!.ref } as never)) as { note?: string; changes?: { note?: string; removedLines?: string[] }; removedLines?: string[]; removed?: unknown[] };
    const said = look === 'act' ? reply.changes! : reply;
    assert.match(String(said.note), NAMED, look);
    assert.equal(JSON.stringify([said.removedLines, reply.removed]).includes('Stop it'), false, look);
  }
});
