import assert from 'node:assert/strict';
import test from 'node:test';
import type { RawEval } from '../webarena/rawManifest.js';
import { HelperError, type LiveHelpers } from '../webarena/helpers.js';
import { NotRecorded, RecordedPage, scoreOfficial, type OfficialPage } from '../webarena/official.js';
import { RecordingPage, ReplayPage } from '../webarena/trace.js';

/**
 * The official evaluation written down and run again (webarena/trace.ts): the replay gives the recorded score without
 * a page, and any difference between what was asked then and what is asked now gives no score.
 */

const URL_ = 'http://127.0.0.1:1/user/me', NEXT = 'http://127.0.0.1:1/orders';
const spec = (targets: Array<{ url: string; locator: string; must: string[]; prep_actions?: string[] }>): RawEval => ({ eval_types: ['program_html'], reference_answers: null, reference_url: '', program_html: targets.map(t => ({ url: t.url, locator: t.locator, required_contents: { must_include: t.must }, ...(t.prep_actions ? { prep_actions: t.prep_actions } : {}) })) }) as unknown as RawEval;
const page = () => new RecordedPage(URL_, { [URL_]: { evaluations: { "document.querySelector('.bio').outerText": { value: 'I am a robot' }, "document.querySelector('.none').outerText": { throws: 'null has no outerText' } } }, [NEXT]: { content: '<p>order 7</p>' } });
const shop: LiveHelpers = { call: async name => { if (name === 'shopping_get_latest_order_url') return NEXT; throw new HelperError('the shop lists no order'); } };
const run = (e: RawEval, p: OfficialPage, helpers: LiveHelpers) => scoreOfficial(e, { answer: '', final_url: URL_, adaptation: [] }, p, { tokenizer: null, last_page: 'rebuilt', helpers });

test('trace: the evaluator asked again gets the recorded answers, in order, and nothing else', async () => {
  const e = spec([{ url: URL_, locator: "document.querySelector('.bio').outerText", must: ['robot'] }, { url: 'func:shopping_get_latest_order_url()', locator: '', must: ['order 7'] }]);
  const recording = new RecordingPage(page()), live = await run(e, recording, recording.helpers(shop));
  assert.deepEqual([live.status, live.score], ['scored', 1]);
  assert.deepEqual(recording.ops.map(o => o.op), ['url', 'goto', 'evaluate', 'url', 'helper', 'goto', 'content']);
  const again = (ops = recording.ops) => { const p = new ReplayPage(ops); return run(e, p, p.helpers({ call: async () => { throw new Error('nothing live is asked'); } })).then(score => ({ score, left: p.left })); };
  assert.deepEqual(await again(), { score: live, left: 0 });

  const short = await again(recording.ops.slice(0, -1));
  assert.deepEqual([short.score.status, short.score.score], ['unavailable', null], 'an operation that was not recorded');
  assert.match(short.score.components[0].reason!, /nothing more where the evaluator asks for content/);
  const swapped = [...recording.ops]; [swapped[2], swapped[1]] = [swapped[1], swapped[2]];
  assert.equal((await again(swapped)).score.status, 'unavailable', 'the same operations in another order');
  assert.equal((await again([...recording.ops, recording.ops[0]])).left, 1, 'one more than was asked for is reported, and the judge gives no score');
  await assert.rejects(new ReplayPage(recording.ops).goto(NEXT), NotRecorded);
});

test('trace: what failed on the page or in the shop fails the same way again', async () => {
  const wrong = spec([{ url: URL_, locator: "document.querySelector('.none').outerText", must: ['robot'] }]);
  const recording = new RecordingPage(page()), live = await run(wrong, recording, recording.helpers(shop));
  assert.deepEqual([live.status, live.score], ['scored', 0], 'the original scores a missing element 0');
  const replay = new ReplayPage(recording.ops);
  assert.deepEqual(await run(wrong, replay, replay.helpers(shop)), live);

  const refused = spec([{ url: URL_, locator: "func:shopping_get_sku_latest_review_author('B1')", must: ['x'] }]);
  const second = new RecordingPage(page()), stopped = await run(refused, second, second.helpers(shop));
  assert.deepEqual([stopped.status, stopped.score, stopped.infrastructure], ['unavailable', null, true], 'a shop that does not answer is no 0');
  const replayed = new ReplayPage(second.ops);
  assert.deepEqual(await run(refused, replayed, replayed.helpers(shop)), stopped);
});

test('a page rebuilt on the copy does not stand for the attempt\'s own last page', async () => {
  const last = spec([{ url: 'last', locator: "document.querySelector('.bio').outerText", must: ['robot'] }]);
  const rebuilt = await run(last, page(), shop);
  assert.deepEqual([rebuilt.status, rebuilt.score], ['unavailable', null]);
  assert.match(rebuilt.components[0].reason!, /what was typed and never saved/);
  const live = await scoreOfficial(last, { answer: '', final_url: URL_, adaptation: [] }, page(), { tokenizer: null, helpers: shop });
  assert.deepEqual([live.status, live.score], ['scored', 1], 'the attempt\'s own page would have scored');
  // After the evaluator itself navigated, "last" is the page it opened, on the original too.
  const after = await run(spec([{ url: URL_, locator: "document.querySelector('.bio').outerText", must: ['robot'] }, { url: 'last', locator: "document.querySelector('.bio').outerText", must: ['robot'] }]), page(), shop);
  assert.deepEqual([after.status, after.score], ['scored', 1]);
});
