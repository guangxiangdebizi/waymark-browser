import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Actor } from '../src/audit/Actor.js';
import { runAs } from '../src/audit/Actor.js';
import { parseExtract } from '../src/browser/perception/extractSpec.js';
import { toolNeed } from '../src/core/auth/toolPolicy.js';
import { wholeMs } from '../src/core/readTypes.js';
import { DEFAULT_SAFETY } from '../src/core/safetyTypes.js';
import type { WaymarkError } from '../src/errors.js';
import { createMcpServer } from '../src/mcp/server.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';
import { boardLines, cellText, documentLines, FEED, GRID, gridHeader, gridLines, messages, posts, rows, scrollingSite, tableLines } from './fixtures/scrollingPages.js';

// read {whole}: pages that hold only what is in view, read to their end and compared with what they stand for (#269). How
// the looks are put together is tested without a browser in tests/weave.test.ts.

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness(scrollingSite); });
after(async () => { await h.close(); });

const lines = (text: string) => text.split('\n').filter(Boolean);
const whole = (id: number, more: Record<string, unknown> = {}) => h.runtime.read(id, undefined, 'text', { whole: true, timeoutMs: 250_000, ...more });
const refused = (work: Promise<unknown>) => work.then(() => assert.fail('it was not refused'), (error: WaymarkError) => error);
/** What an action of an agent would leave on a page. */
const WATCH = `window.touched = []; for (const kind of ['click', 'mousedown', 'mousemove', 'wheel', 'keydown', 'focus']) addEventListener(kind, () => touched.push(kind), true)`;

const PAGES: Array<[path: string, what: string, truth: () => string[]]> = [
  ['/list', '5,000 rows of different heights, whose elements are used again', () => ['Entries', 'Home', ...rows(), 'About this list']],
  ['/list-measured', 'a list that learns how high its rows are', () => ['Entries', 'Home', ...rows(1200), 'About this list']],
  ['/document', 'a document in a frame with a scroller of its own', documentLines],
  ['/grid', 'a grid that is virtual in both directions, with a header beside it', () => ['Quarterly figures', gridHeader(), ...gridLines()]],
  ['/grid-bare', 'the same without any roles', () => ['Quarterly figures', gridHeader(), ...gridLines()]],
  ['/feed-slow', 'a feed that asks for more, once with an answer after four seconds', () => ['My feed', ...posts(), 'That is all']],
  ['/board', 'groups with headings that stick, whose cards come from the server, beside a menu', () => ['Menu', 'Reports', 'Settings', ...boardLines(), 'Help']],
  ['/chat', 'a conversation that begins at its end and loads older messages above', () => ['Conversation', ...messages()]],
  ['/table', 'a table with empty rows for what is missing, in a shadow root', tableLines]
];
for (const [path, what, truth] of PAGES) {
  test(`whole: ${what}`, { timeout: 280_000 }, async t => {
    const { id, page } = await h.open(path);
    await page.waitForTimeout(400);
    await page.evaluate(WATCH);
    const before = lines((await h.runtime.read(id, 10_000_000)).text), started = Date.now(), reply = await whole(id), got = lines(reply.text), want = truth();
    t.diagnostic(`${want.length} lines, ${before.length} of them without whole; ${reply.scrolls} scrolls, ${Date.now() - started} ms`);
    assert.ok(before.length < want.length || path.startsWith('/grid'), 'a read sees a part');
    assert.deepEqual(path === '/document' ? got.slice(got.indexOf('Shared document') + 1) : got, want);
    assert.deepEqual([reply.whole, reply.stopped, reply.truncated], [true, 'end', false]);
    assert.deepEqual(await page.evaluate('touched'), [], 'no pointer, key or click');
  });
}

test('whole waits for a reverse list that defers loading older rows until scrolling stops', async () => {
  const { id, page } = await h.open('/still');
  const rows = Array.from({ length: 20 }, (_, i) => 'Message ' + (20 - i));
  await page.evaluate(texts => {
    const box = document.createElement('div');
    box.id = 'chat';
    box.style.cssText = 'display:flex;flex-direction:column-reverse;overflow:auto;height:200px';
    for (const textContent of texts) box.append(Object.assign(document.createElement('div'), { textContent }));
    document.body.replaceChildren(box);
    box.addEventListener('scroll', () => setTimeout(() => {
      if (box.scrollTop + box.scrollHeight - box.clientHeight <= 1) box.insertAdjacentHTML('beforeend', '<div>First</div>');
    }, 400), { once: true });
  }, rows);
  const reply = await whole(id, { whole: '#chat' });
  assert.deepEqual(lines(reply.text), ['First', ...rows.reverse()]);
  assert.equal(reply.whole, true);
  assert.equal(await page.evaluate('document.querySelector("#chat").scrollTop'), 0);
});

test('a plain read or grep says that the page holds only what is in view, and only then', async () => {
  const notes: Array<string | undefined> = [];
  for (const path of ['/list', '/document', '/grid', '/unlaid', '/article', '/still']) {
    const { id, page } = await h.open(path);
    await page.waitForTimeout(300);
    notes.push((await h.runtime.read(id)).note);
    assert.equal(/only the text that is in view/.test((await h.runtime.grepSource(id, 'content')).note ?? ''), /only the text that is in view/.test(notes.at(-1) ?? ''), path);
  }
  assert.deepEqual(notes.map(note => /(e\d+) \((\d+) screens\) seems to hold only the text that is in view/.test(note ?? '')), [true, true, true, true, false, false]);
});

test('what is said about a text that was waited for is said of the page that has it', async () => {
  for (const look of [(id: number) => h.runtime.read(id), (id: number) => h.runtime.grepSource(id, 'content')]) {
    const { text, note } = await look((await h.open('/unlaid-late')).id);
    assert.match(text, /Part 0/);
    assert.match(note ?? '', /only the text that is in view/);
  }
});

test('a page that is all there is read at once, and one that does not scroll is whole as it is', async () => {
  const article = await h.open('/article'), all = await whole(article.id);
  assert.deepEqual([all.whole, all.stopped, all.scrolls, lines(all.text).length], [true, 'end', 1, 301]);
  assert.equal(all.text, (await h.runtime.read(article.id, 10_000_000)).text, 'the text is that of a plain read');
  // The browser itself leaves out of the text what it has not laid out yet.
  const unlaid = await h.open('/unlaid');
  assert.ok(lines((await h.runtime.read(unlaid.id, 10_000_000)).text).length < 100);
  assert.deepEqual([lines((await whole(unlaid.id)).text).length], [400]);
  const still = await h.open('/still'), short = await whole(still.id);
  assert.deepEqual([short.whole, short.stopped, short.scrolls, short.text], [true, 'end', 0, 'Short\n\nNothing to scroll.']);
});

test('a page that has nothing yet when it is asked is waited for, and not called whole without its list', async () => {
  // Both come with the answer to the first request, which is still out when the page has loaded.
  for (const path of ['/feed', '/chat']) {
    const { id } = await h.open(path), text = await whole(id);
    assert.deepEqual([lines(text.text).length, text.whole], [path === '/feed' ? posts().length + 2 : messages().length + 1, true], path);
  }
  const { id } = await h.open('/feed'), items = await h.runtime.extract(id, { each: 'article', fields: { text: '.' }, whole: true });
  assert.deepEqual([items.count, items.whole], [FEED.posts, true]);
});

test('a feed without an end stops where the caller says', async () => {
  const { id, page } = await h.open('/feed-endless');
  await page.waitForTimeout(500);
  const scrolls = await whole(id, { scrolls: 3 });
  assert.deepEqual([scrolls.whole, scrolls.stopped, scrolls.scrolls], [false, 'scrolls', 3]);
  assert.deepEqual(lines(scrolls.text).slice(1, 41), posts(40), 'what was read is right');
  const started = Date.now(), time = await whole(id, { timeoutMs: 5000 });
  assert.deepEqual([time.whole, time.stopped], [false, 'time']);
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
  // Any time will do, also one that is over at once: what was in view comes back.
  const blink = await whole(id, { timeoutMs: 1 });
  assert.deepEqual([blink.whole, blink.stopped, lines(blink.text).includes(posts(1)[0]!)], [false, 'time', true]);
  const items = await h.runtime.extract(id, { each: 'article', fields: { text: '.' }, whole: true, maxItems: 100 });
  assert.deepEqual([items.whole, items.stopped, items.items.map(item => item.values.text)], [false, 'maxItems', posts(100)]);
  assert.equal(await page.evaluate('scrollY'), 0);
  // Without a word the walk ends before the call itself would.
  assert.deepEqual([wholeMs({}), wholeMs({ scrolls: 100 }), wholeMs({ timeoutMs: 5 })], [90_000, 400_000, 5]);
});

test('whole reads and extractions leave no network listeners on the restored tab', async () => {
  const { id, page } = await h.open('/list-short');
  const events = ['request', 'requestfinished', 'requestfailed', 'framenavigated'];
  const count = () => events.map(name => (page as unknown as { listenerCount(name: string): number }).listenerCount(name));
  const before = count();
  assert.equal((await whole(id, { scrolls: 1 })).stopped, 'scrolls');
  assert.deepEqual(count(), before);
  const items = await h.runtime.extract(id, { each: '.row', fields: { text: '.' }, whole: true, maxItems: 2 });
  assert.equal(items.stopped, 'maxItems');
  assert.deepEqual(count(), before);
});

test('the page stands where it stood, with the same line at the top', { timeout: 120_000 }, async () => {
  for (const [path, box, x] of [['/list', '#list', 0], ['/list-measured', '#list', 0], ['/document', '#scroll', 0], ['/grid', '#body', 700]] as const) {
    const { id, page } = await h.open(path), at = path === '/document' ? page.frames()[1] : page;
    await page.waitForTimeout(300);
    await at.evaluate(`document.querySelector('${box}').scrollTo(${x}, 5333)`);
    // Until the rows for this place are drawn, the point lies on the element that holds them all.
    const top = `(() => { const box = document.querySelector('${box}').getBoundingClientRect(), el = document.elementFromPoint(box.left + 30, box.top + 40); return el.getBoundingClientRect().height < box.height && [el.textContent.slice(0, 40), Math.round(el.getBoundingClientRect().top - box.top), document.querySelector('${box}').scrollLeft]; })()`;
    const drawn = async () => await (await at.waitForFunction(top)).jsonValue(), before = await drawn();
    // Far enough to pass the place, and not to the end.
    assert.equal((await whole(id, { scrolls: 40 })).stopped, 'scrolls');
    assert.deepEqual(await drawn(), before, path);
  }
});

test('values of every item, equal ones as often as they are there, and columns that were out of view', { timeout: 120_000 }, async () => {
  const short = await h.open('/list-short'), list = await h.runtime.extract(short.id, { each: '.row', fields: { text: '.' }, whole: true });
  assert.deepEqual([list.items.map(item => item.values.text), list.whole, list.stopped], [rows(400), true, 'end']);
  // The elements show other rows now, so only the rows on the page keep a ref, and it is theirs.
  const held = list.items.filter(item => item.ref);
  assert.ok(held.length > 3 && held.length < 25, `${held.length} refs`);
  for (const item of held.slice(0, 3)) assert.equal(await (h.runtime as unknown as { s: { ops: { locator(page: number, ref: string): { textContent(): Promise<string> } } } }).s.ops.locator(short.id, item.ref!).textContent(), item.values.text);

  const feed = await h.open('/feed'), all = await h.runtime.extract(feed.id, { each: 'article', fields: { text: '.' }, whole: true });
  assert.deepEqual([all.items.map(item => item.values.text), all.items.every(item => item.ref)], [posts(), true]);
  const keyed = await h.runtime.extract(feed.id, { each: 'article', fields: { text: '.' }, key: 'text', whole: true });
  assert.deepEqual([keyed.count, keyed.duplicates], [new Set(posts()).size, FEED.posts - new Set(posts()).size]);

  const grid = await h.open('/grid'), column = (row: number, n: number) => cellText(row, n) || null;
  const far = await h.runtime.extract(grid.id, { each: '#inner > [role=row]', fields: { near: { column: 'Column 1' }, far: { column: 'Column 30' }, last: { column: 'Column 44' } }, whole: true });
  assert.deepEqual([far.whole, far.items.map(item => item.values)], [true, Array.from({ length: GRID.rows }, (_, row) => ({ near: column(row, 1), far: column(row, 30), last: column(row, 44) }))]);
  const cut = await h.runtime.extract(grid.id, { each: '#inner > [role=row]', fields: { all: '.' }, whole: true, scrolls: 12 });
  assert.equal(cut.whole, false);
  assert.match((cut as { note?: string }).note!, /^all: what this says depends on the columns in view/);
});

test('one part of the page can be named, and what else was not gone through is said', async () => {
  const { id } = await h.open('/two');
  const main = await whole(id), small = await whole(id, { whole: '#small' });
  assert.deepEqual([main.whole, main.stopped, small.whole], [false, 'end', true]);
  assert.match(main.text, /Top of the big one[^]*Top of the side[^]*line 29/);
  const [, ref] = /Only what is in view was read of (e\d+) \(8 screens\); name one with whole/.exec(main.note!) ?? assert.fail(main.note);
  assert.equal((await whole(id, { whole: ref })).whole, true);
  assert.equal((await refused(whole(id, { whole: '#nothing' }))).code, 'TARGET_NOT_FOUND');
  assert.equal((await refused(whole(id, { whole: 'div[' }))).code, 'USAGE');
  assert.equal((await refused(whole(id, { scrolls: 0.5 }))).code, 'USAGE');
  assert.equal((await refused(h.runtime.read(id, undefined, 'html', { whole: true }))).code, 'USAGE');
  assert.throws(() => parseExtract({ fields: { a: 'b' }, whole: true }), { code: 'USAGE' });
});

test('a page that goes away in between gives what was read, and a person who takes the tab ends it there', async () => {
  const left = await h.open('/leaves'), gone = await whole(left.id);
  assert.deepEqual([gone.whole, gone.stopped], [false, 'moved']);
  assert.deepEqual(lines(gone.text).slice(0, 40), ['Entries', 'Home', ...rows(38)]);

  const { id, page } = await h.open('/list'), takeovers = (h.runtime as unknown as { s: { tabTakeovers: { add(id: number): void; delete(id: number): void } } }).s.tabTakeovers;
  const actor = { agent: 'a5', source: 'declared', transport: 'mcp-http', session: 'a5' } as Actor;
  const reading = refused(runAs(actor, () => whole(id)));
  await page.waitForFunction('document.querySelector("#list").scrollTop > 3000');
  takeovers.add(id);
  const error = await reading, stands = await page.evaluate('document.querySelector("#list").scrollTop') as number;
  assert.equal(error.code, 'HUMAN_TAKEOVER');
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate('document.querySelector("#list").scrollTop'), stands, 'nothing moves in the hands of the person');
  assert.ok(stands > 3000);
  takeovers.delete(id);
});

test('in dry-run nothing moves, and the reply says that this is not all', async () => {
  const config = h.runtime.getConfig(), { id, page } = await h.open('/list');
  await page.evaluate(`document.querySelector('#list').scrollTo(0, 900)`);
  await page.waitForTimeout(200);
  config.safety = { ...DEFAULT_SAFETY, mode: 'dry-run' };
  try {
    const actor = { agent: 'a6', source: 'declared', transport: 'mcp-http', session: 'a6' } as Actor, reply = await runAs(actor, () => whole(id));
    assert.deepEqual([reply.whole, reply.scrolls, await page.evaluate('document.querySelector("#list").scrollTop')], [false, 0, 900]);
    assert.match(reply.note!, /dry-run/);
    const items = await runAs(actor, () => h.runtime.extract(id, { each: '.row', fields: { text: '.' }, whole: true }));
    assert.deepEqual([items.whole, items.count < 40], [false, true]);
  } finally { config.safety = { ...DEFAULT_SAFETY }; }
});

test('over MCP the text comes in parts without going through the page again, with the right to act', async () => {
  const actor = { agent: 'a7', source: 'declared', transport: 'mcp-http', session: 'a7' } as Actor;
  const server = createMcpServer(h.runtime, {} as never, { toolProfile: { profile: 'core' }, actor: () => actor }), client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const read = async (args: Record<string, unknown>) => {
    const { content: [{ text }], isError } = await client.callTool({ name: 'read', arguments: args }) as { content: Array<{ text: string }>; isError?: boolean };
    return { isError: Boolean(isError), ...JSON.parse(text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_'))) };
  };
  try {
    const first = await read({ url: `${h.base}/list-measured`, newTab: true, whole: true });
    assert.deepEqual([first.isError, first.whole, first.stopped, 'nextOffset' in first], [false, true, 'end', false]);
    let text: string = first.text, parts = 1;
    for (let rest = first.leftOut[0].rest; rest; parts++) { const part = await read({ rest }); text += part.text; rest = part.leftOut?.[0].rest; }
    assert.deepEqual([lines(text), parts > 1], [['Entries', 'Home', ...rows(1200), 'About this list'], true]);
    const found = await read({ page: first.page, whole: true, grep: 'Row 1111 ' });
    assert.deepEqual([found.matches, found.whole], [1, true]);
    const file = await read({ page: first.page, whole: true, save: true });
    assert.ok(file.file.bytes > 20_000 && file.text.length <= 1000);
    assert.equal((await read({ page: first.page, scrolls: 3 })).code, 'USAGE');
  } finally { await client.close(); }
  assert.deepEqual([toolNeed('read', undefined, {}), toolNeed('read', undefined, { whole: false }), toolNeed('read', undefined, { whole: true })], [{ scope: 'read' }, { scope: 'read' }, { scope: 'act' }]);
  const event = h.runtime.audit.list(200, item => item.action === 'read' && (item.detail as { whole?: boolean })?.whole === true)[0];
  assert.doesNotMatch(JSON.stringify(event), /harbour/, 'the ledger has numbers, not the text');
});
