import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { RefNumbers } from '../src/browser/perception/refRegistry.js';
import { perceptionHarness, refLines, refOf, type PerceptionHarness } from './fixtures/perception.js';

const LOG = `<script>window.clicked = []; document.addEventListener('click', e => { const hit = e.target.closest('button,a'); if (hit) window.clicked.push(hit.textContent); }, true);</script>`;
const PAGES: Record<string, string> = {
  '/one': `<body>${LOG}<button onclick="location.href='/two'">Next</button><button>Second on one</button></body>`,
  '/two': `<body>${LOG}<button>Delete everything</button><button>Second on two</button></body>`,
  '/late': `<body>${LOG}<header></header><footer><button>Refund</button><button>Community</button></footer></body>`,
  '/clone': `<body>${LOG}<ul><li><button id="first">Row</button></li></ul></body>`,
  '/shell': `<body>${LOG}<button>Shell</button><iframe src="/inner" width="300" height="200"></iframe></body>`,
  '/inner': `<body>${LOG}<button>Inner</button></body>`,
  '/spa': `<body style="min-height:1600px">${LOG}<h1>Console</h1><p>${'A paragraph long enough to read while the agent thinks about it. '.repeat(3)}</p>
    <div role="tablist"><button role="tab" onclick="document.getElementById('view').textContent = 'International'">International site</button></div>
    <div id="view">Domestic</div><p><a href="/two">Documentation of the console</a></p></body>`
};

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(PAGES); });
after(async () => { await h.close(); });
const code = (expected: string) => (error: { code?: string }) => { assert.equal(error.code, expected, String(error)); return true; };
const refs = (text: string) => refLines(text).map(line => /e\d+/.exec(line)![0]);

test('#74: a ref from before a navigation never names an element of the next document', async () => {
  const { id, page } = await h.open('/one');
  const first = await h.runtime.snapshot(id), old = refs(first.text);
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(first.text, /"Next"/) });
  assert.match(page.url(), /\/two$/);
  const second = await h.runtime.snapshot(id);
  assert.deepEqual(refs(second.text).filter(ref => old.includes(ref)), [], second.text);
  for (const ref of old) await assert.rejects(h.runtime.act({ page: id, kind: 'click', ref }), code('STALE_REF'));
  assert.deepEqual(await page.evaluate('window.clicked'), [], 'the old refs clicked something on the new page');

  // The same holds for navigate, and for a reload that keeps the address.
  await h.runtime.navigateAction(id, 'url', `${h.base}/one`);
  const third = refs((await h.runtime.snapshot(id)).text);
  await page.reload();
  const fourth = refs((await h.runtime.snapshot(id)).text);
  assert.equal(new Set([...old, ...refs(second.text), ...third, ...fourth]).size, 8);
});

test('#74: attributes stamped back onto a rebuilt document do not collide with new refs', async () => {
  const { id, page } = await h.open('/late');
  const seen = refs((await h.runtime.snapshot(id)).text);
  await page.reload();
  // What a restore by path or a page that caches its own markup leaves behind, followed by late hydration.
  await page.evaluate(names => {
    document.querySelectorAll('footer button').forEach((el, i) => el.setAttribute('data-agent-ref', names[i]));
    document.querySelector('header')!.innerHTML = '<button>Submit</button><button>Tencent Cloud</button>';
  }, seen);
  const now = await h.runtime.snapshot(id), listed = refs(now.text);
  assert.equal(listed.length, 4, now.text);
  assert.equal(new Set(listed).size, 4, now.text);
  assert.deepEqual(listed.filter(ref => seen.includes(ref)), [], 'the restamped elements are other nodes than the ones the refs were given to');
});

test('#74: a copy of an element gets a ref of its own, and the original keeps its ref', async () => {
  const { id, page } = await h.open('/clone');
  const ref = refOf((await h.runtime.snapshot(id)).text, /"Row"/);
  await page.evaluate(`{ const li = document.querySelector('li'), copy = li.cloneNode(true); copy.firstChild.textContent = 'Copy'; li.before(copy); }`);
  // Before the next snapshot two elements carry the attribute: the ref still means the one it was given to.
  await h.runtime.act({ page: id, kind: 'click', ref });
  assert.deepEqual(await page.evaluate('window.clicked'), ['Row']);
  const after = await h.runtime.snapshot(id);
  assert.equal(refOf(after.text, /"Row"/), ref);
  assert.notEqual(refOf(after.text, /"Copy"/), ref);

  // The original goes away; its copy must not inherit the ref.
  await page.evaluate(`{ const li = document.querySelector('#first:not([data-gone])').closest('ul').lastElementChild, copy = li.cloneNode(true); li.replaceWith(copy); }`);
  await assert.rejects(h.runtime.act({ page: id, kind: 'click', ref }), code('STALE_REF'));
  assert.deepEqual(await page.evaluate('window.clicked'), ['Row']);
});

test('#74: a page that strips unknown attributes does not cost an element its ref', async () => {
  const { id, page } = await h.open('/clone');
  const ref = refOf((await h.runtime.snapshot(id)).text, /"Row"/);
  await page.evaluate(`for (const el of document.querySelectorAll('[data-agent-ref]')) el.removeAttribute('data-agent-ref')`);
  await h.runtime.act({ page: id, kind: 'click', ref });
  assert.deepEqual(await page.evaluate('window.clicked'), ['Row']);
  assert.equal(refOf((await h.runtime.snapshot(id)).text, /"Row"/), ref);
});

interface IdleInternals {
  scene(id: number, page: unknown): Promise<{ scene: { allow: { visit: boolean; scroll: boolean; reason?: string } } } | undefined>;
  prepare(page: unknown, restore: unknown): Promise<void>;
  restore(id: number, page: unknown, visit: unknown, visited: string): Promise<{ restored: string }>;
}
const idleOf = (harness: PerceptionHarness) => (harness.runtime as unknown as { s: { ambient: IdleInternals } }).s.ambient;

test('#74: an idle visit that comes back to a rebuilt page retires the refs instead of moving them to other elements', async () => {
  const { id, page } = await h.open('/spa'), idle = idleOf(h);
  const ref = refOf((await h.runtime.snapshot(id)).text, /"International site"/);
  const restore = { scrollX: 0, scrollY: 0, refs: [ref] };
  await idle.prepare(page, restore);
  await page.goto(`${h.base}/two`);
  // The page is served anew, and where the tab was there is another control now.
  await page.route('**/spa', route => route.fulfill({ contentType: 'text/html', headers: { 'cache-control': 'no-store' }, body: PAGES['/spa'].replace('International site', 'Delete site') }));
  await page.goto(`${h.base}/spa`);
  assert.equal((await idle.restore(id, page, { url: `${h.base}/spa`, restore }, `${h.base}/two`)).restored, 'rebuilt');
  assert.equal(await page.locator('[data-agent-ref]').count(), 0);
  await assert.rejects(h.runtime.act({ page: id, kind: 'click', ref }), code('STALE_REF'));
  assert.deepEqual(await page.evaluate('window.clicked'), []);
});

test('#74: a document the agent has acted on is not left by an idle visit; the next document may be', async () => {
  const site = h.otherSite; // idle visits to the other origin are still allowed after the rebuilt return above
  const { id } = await h.runtime.tabs('new', undefined, `${site}/spa`) as { id: number }, page = await h.runtime.getPage(id), idle = idleOf(h);
  const text = (await h.runtime.snapshot(id)).text;
  assert.equal((await idle.scene(id, page))?.scene.allow.visit, true);
  await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /"International site"/) });
  assert.equal(await page.textContent('#view'), 'International');
  const allow = (await idle.scene(id, page))!.scene.allow;
  assert.equal(allow.visit, false, 'leaving would reset the view the agent switched to');
  assert.equal(allow.scroll, true, 'idle behaviour inside the page goes on');
  await h.runtime.navigateAction(id, 'url', `${site}/spa`);
  assert.equal((await idle.scene(id, page))?.scene.allow.visit, true);
});

test('#74: a document that answers late has not handed out numbers another document was given meanwhile', async () => {
  const numbers = new RefNumbers();
  assert.deepEqual(await numbers.hand(1, async after => ({ seq: after + 5 })), { seq: 5 });
  let answer!: (seq: number) => void, given = -1;
  const hung = numbers.hand(1, after => { given = after; return new Promise<{ seq: number }>(resolve => { answer = seq => resolve({ seq }); }); });
  const next = await numbers.hand(1, async after => ({ seq: after + 1 }));
  answer(given + 40);
  await hung;
  assert.equal(given, 5);
  assert.ok(next.seq > given + 40, `${next.seq} is among the numbers the hung document may use`);
  const last = await numbers.hand(1, async after => ({ seq: after + 1 }));
  assert.ok(last.seq > next.seq);
});
