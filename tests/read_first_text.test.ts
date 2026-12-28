import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { evaluateIdentity } from '../src/browser/perception/identityRegistry.js';
import { classifyReadOutcome, EMPTY_PROBE } from '../src/browser/perception/readOutcome.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #379: a page that shows its content a moment after it came, with a frame nobody sees that has an error in it.
// #372: a page that is the one asked for although its canonical link names the whole; and a sign-in that came instead.
const LATER = (ms: number) => `<body><div id="app"></div><iframe src="/refused" width="0" height="0"></iframe><iframe src="/refused" style="position:absolute;left:-9999px" width="300" height="200"></iframe>
<script>setTimeout(() => { document.getElementById('app').innerHTML = '<h1>Videos</h1><ul><li>First video</li><li>Second video</li></ul>'; }, ${ms})</script></body>`;
let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness({
    '/later': LATER(900), '/never': LATER(60_000), '/refused': "<body>401. That's an error. The server cannot process the request because it is malformed.</body>",
    '/framed': '<body><iframe src="/inner" width="600" height="300"></iframe></body>', '/inner': '<body><p>The whole document is in this frame.</p></body>',
    '/enter?next=%2Fhot': '<body><h1>Welcome back</h1><form><input type="tel" placeholder="Number"><input placeholder="Code"><button>Go on</button></form></body>',
    '/region?next=%2Fhot': '<body><h1>Where are you?</h1><button>Here</button><button>There</button></body>'
  });
});
after(() => h.close());

test('#379 what a page shows a moment later is waited for; an unseen frame never stands in for it', async () => {
  const { id } = await h.open('/later');
  const read = await h.runtime.read(id);
  assert.match(read.text, /First video\s+Second video/);
  assert.doesNotMatch(read.text, /401/);
  assert.equal(read.outcome, 'content');
});

test('#379 a page that shows nothing says so, and not what an unseen frame says', async () => {
  const { id } = await h.open('/never');
  const began = Date.now(), read = await h.runtime.read(id);
  assert.doesNotMatch(read.text, /401/);
  assert.equal(read.outcome, 'empty');
  assert.match(read.note ?? '', /still be loading/);
  assert.ok(Date.now() - began < 8000);
});

test('#379 the name of an app is not the page while its scripts are on their way; a page that says two letters is', async () => {
  const site = await perceptionHarness(({ url }) => url === '/late' ? { json: 1, delayMs: 1200 } : url === '/short' ? { html: '<body>OK</body>' } : { html: "<body><b>W</b><script src='/late'></script><script>setTimeout(() => { document.body.innerHTML += '<h1>What the app shows</h1>'; }, 600)</script></body>" });
  try {
    const { id, page } = await site.open('/short');
    let began = Date.now();
    assert.equal((await site.runtime.read(id)).text.trim(), 'OK');
    assert.ok(Date.now() - began < 1000, `${Date.now() - began} ms`);
    await page.evaluate("void (location.href = '/app')");
    await page.waitForURL('**/app', { waitUntil: 'commit' });
    began = Date.now();
    const read = await site.runtime.read(id);
    assert.match(read.text, /What the app shows/);
    assert.notEqual(read.outcome, 'empty');
    assert.ok(Date.now() - began < 4500, `${Date.now() - began} ms`);
  } finally { await site.close(); }
});

test('#379 a page that is a frame, and an empty tab, are not waited for', async () => {
  const { id } = await h.open('/framed');
  await h.runtime.read(id);
  const began = Date.now(), read = await h.runtime.read(id);
  assert.match(read.text, /whole document is in this frame/);
  assert.ok(Date.now() - began < 1500, `${Date.now() - began} ms`);
});

test('#372 a canonical link that names the whole is no other page; one that names another item is', () => {
  const same = (asked: string, canonical: string) => evaluateIdentity(asked, asked, canonical).match;
  for (const [asked, canonical] of [
    ['https://www.youtube.com/@NASA/shorts', 'https://www.youtube.com/@NASA'], ['https://www.youtube.com/@NASA/streams', 'https://www.youtube.com/channel/UCLA_DiR1FfKNvjuUpBHmylQ'],
    ['https://shop.test/lists/shoes?page=3', 'https://shop.test/lists/shoes'], ['https://app.test/reports/weekly', 'https://app.test/'],
    ['https://news.test/article/LF3G8EBD051492LM.html', 'https://news.test/dy/article/LF3G8EBD051492LM.html'], ['https://shop.test/dp/B0ABCD1234', 'https://shop.test/Blue-Shoe-Long-Name/dp/B0ABCD1234']
  ]) assert.equal(same(asked, canonical), true, `${asked} -> ${canonical}`);
  for (const [asked, canonical] of [
    ['https://shop.test/product/blue-shoe', 'https://shop.test/product/red-shoe'], ['https://shop.test/dp/B0ABCD1234', 'https://shop.test/Red-Shoe/dp/B0ZZZZ9999'],
    ['https://news.test/post/77', 'https://news.test/archive/78-the-other-one'], ['https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/watch?v=abd']
  ]) {
    const verdict = evaluateIdentity(asked, asked, canonical);
    assert.equal(verdict.match, false, `${asked} -> ${canonical}`);
    assert.match(verdict.reason!, /^canonical URL/);
  }
});

test('#372 where the browser ended up: the same id is the same item, another path is not, and a gate leads back', () => {
  assert.equal(evaluateIdentity('https://m.news.test/news/article/LF3G8EBD051492LM.html', 'https://www.news.test/dy/article/LF3G8EBD051492LM.html').match, true);
  const moved = evaluateIdentity('https://news.test/a/one', 'https://news.test/b/two');
  assert.deepEqual([moved.match, moved.gate], [false, undefined]);
  for (const to of ['https://site.test/signin?next=%2Fhot', 'https://site.test/enter?back=https%3A%2F%2Fsite.test%2Fhot']) assert.equal(evaluateIdentity('https://site.test/hot', to).gate, true, to);
  assert.equal(evaluateIdentity('https://site.test/hot', 'https://site.test/cold?from=%2Felsewhere').gate, undefined);
  const identity = evaluateIdentity('https://site.test/hot', 'https://site.test/signin?next=%2Fhot'), dom = { ...EMPTY_PROBE, textLength: 300 };
  assert.equal(classifyReadOutcome({ final: 'https://site.test/signin?next=%2Fhot', httpStatus: 200, identity, dom }).outcome, 'identity_mismatch');
  assert.equal(classifyReadOutcome({ final: 'https://site.test/signin?next=%2Fhot', httpStatus: 200, identity, dom: { ...dom, structuralAuth: { ...dom.structuralAuth, hasAccountInput: true } } }).outcome, 'login_wall');
});

test('#372 a sign-in with a number and a code is one; a page that asks for the region is not', async () => {
  const { id, page } = await h.open('/enter'), at = new URL(page.url());
  for (const [path, outcome] of [['/enter', 'login_wall'], ['/region', 'identity_mismatch']]) {
    await page.goto(`${at.origin}${path}?next=%2Fhot`);
    const read = await h.runtime.read(id, undefined, 'text', { requestedUrl: `${at.origin}/hot` });
    assert.equal(read.outcome, outcome, JSON.stringify(read.evidence));
  }
});
