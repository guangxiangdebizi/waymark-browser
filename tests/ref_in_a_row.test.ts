import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { WaymarkError } from '../src/errors.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// "Delete" is called the same in every row. A list without keys, or one keyed by index, keeps its nodes and puts other
// data into them, so the button that a ref names stands beside somebody else when a message arrives or a row is gone.
const LIST = (keyed: boolean) => `<title>-</title><body><ul id="list"></ul><script>
  let rows = [['Alice Brown', '3 min ago'], ['Bob Stone', '5 min ago'], ['Carol White', '8 min ago'], ['Dan Black', '9 min ago']]; window.gone = [];
  const make = () => { const li = document.createElement('li'); li.innerHTML = '<b></b> <i></i> <button>Delete</button>'; li.querySelector('button').onclick = () => { const at = [...list.children].indexOf(li); gone.push(rows[at][0]); rows = rows.filter((_, i) => i !== at); ${keyed ? 'nodes.delete(li.dataset.who);' : ''} draw(); }; return li; };
  const nodes = new Map(), put = (li, [name, time]) => { li.querySelector('b').textContent = name; li.querySelector('i').textContent = time; };
  const draw = ${keyed ? `() => { list.replaceChildren(...rows.map(row => { let li = nodes.get(row[0]); if (!li) { nodes.set(row[0], li = make()); li.dataset.who = row[0]; } put(li, row); return li; })); }`
    : `() => { while (list.children.length < rows.length) list.append(make()); while (list.children.length > rows.length) list.lastChild.remove(); rows.forEach((row, i) => put(list.children[i], row)); }`};
  draw();</script></body>`;
let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/plain': LIST(false), '/keyed': LIST(true) }); });
after(async () => { await h.close(); });

async function open(path: string) {
  const { id, page } = await h.open(path), refs = (await h.runtime.snapshot(id)).text.split('\n').filter(line => /"Delete"/.test(line)).map(line => /e\d+/.exec(line)![0]);
  return { id, page, refs, remove: (ref: string) => h.runtime.act({ page: id, kind: 'click', ref } as never), gone: () => page.evaluate('gone') as Promise<string[]> };
}
const moved = (was: string, now: string) => (error: WaymarkError) => error.code === 'TARGET_DRIFT' && error.data.reason === 'recycled_dom_node' && String(error.data.expected).startsWith(was) && String(error.data.actual).startsWith(now);

test('a ref whose row has been given to somebody else is not clicked, and the caller is told once who is there now', { timeout: 60_000 }, async () => {
  const { page, refs, remove, gone } = await open('/plain');
  await page.evaluate(`rows = [['Eve Green', 'just now'], ...rows]; draw()`);
  await assert.rejects(remove(refs[2]), moved('Carol White', 'Bob Stone'));
  assert.deepEqual(await gone(), []);
  await remove(refs[2]);
  assert.deepEqual(await gone(), ['Bob Stone'], 'who repeats it means that one');
});

test('that holds for what an own act has moved as well, one by one and in a batch', { timeout: 60_000 }, async () => {
  const one = await open('/plain');
  await one.remove(one.refs[0]);
  await assert.rejects(one.remove(one.refs[1]), moved('Bob Stone', 'Carol White'));
  assert.deepEqual(await one.gone(), ['Alice Brown']);
  const many = await open('/plain'), run = await h.runtime.batch({ page: many.id, steps: [0, 1].map(at => ({ kind: 'click', ref: many.refs[at] })) as never });
  assert.deepEqual([run.stoppedAt, run.steps[1].code, await many.gone()], [1, 'TARGET_DRIFT', ['Alice Brown']]);
});

test('a row that says something new and is still the same one is clicked, and so is one that has moved with its node', { timeout: 60_000 }, async () => {
  const { page, refs, remove, gone } = await open('/plain');
  await page.evaluate(`rows = rows.map(([name]) => [name, '12 min ago']); draw()`);
  await remove(refs[2]);
  assert.deepEqual(await gone(), ['Carol White']);
  const keyed = await open('/keyed');
  await keyed.page.evaluate(`rows = [['Eve Green', 'just now'], ...rows].reverse(); draw()`);
  await keyed.remove(keyed.refs[1]);
  assert.deepEqual(await keyed.gone(), ['Bob Stone']);
});
