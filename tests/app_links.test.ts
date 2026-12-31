import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { WaymarkError } from '../src/errors.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// "Open in the app": the address is one that only a program can open, and none does. The act answered "sent" and nothing
// else, as if the click had not worked, so an agent clicked again (#497).
const agent = { agent: 'codex', source: 'declared', transport: 'mcp-http', session: 'shop' } as Actor;
// A short hex value can also appear in a random trace ID and fail the redaction test.
const SECRET = 'test-only-app-link-secret';
const APP = `wmtest-shop://item/1?id=2&token=${SECRET}`;
const PAGE = `<title>Shop</title><body><p id="said"></p>
  <a id="link" href="${APP}">Open in the app</a> <a id="intent" href="intent://item#Intent;scheme=wmtest-shop;package=org.example;end">Open</a>
  <button id="script" onclick="location.href='${APP}'">Open</button> <button id="late" onclick="setTimeout(() => { location.href = '${APP}'; }, 1200)">Open later</button>
  <a id="tab" target="_blank" href="${APP}">Open</a> <button id="window" onclick="window.open('${APP}')">Open</button>
  <button id="frame" onclick="document.body.append(Object.assign(document.createElement('iframe'), { src: '${APP}' }))">Open</button>
  <button id="web" onclick="location.href='${APP}'; setTimeout(() => { location.href = '/other'; }, 100)">Open, or the web page</button>
  <form action="${APP}"><input type="hidden" name="token" value="${SECRET}"><button id="form">Open</button></form> <a id="redirect" href="/redirect">Open</a>
  <button id="plain" onclick="said.textContent += 'pressed '">Plain</button> <button id="nothing">Nothing</button> <a id="other" href="/other">Other page</a> <a id="void" href="javascript:void 0">Nothing</a></body>`;

interface Reply { outcome?: string; outcomeNote?: string; appLink?: { scheme: string; url: string; note: string }; after?: { url: string }; url?: string }
let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness(({ url }) => url === '/redirect' ? { status: 302, headers: { location: APP } }
    : { html: { '/': PAGE, '/jumps': `<title>Jumps</title><body><p>Our shop is in the app.</p><script>location.href = '${APP}'</script></body>`,
      '/jumps-late': `<title>Jumps</title><body><p>Our shop is in the app.</p><script>setTimeout(() => { location.href = '${APP}'; }, 1500)</script></body>` }[url] ?? '<title>Other</title><body>Other page</body>' },
  config => { config.capabilities.pacing = 'action.pacing.off'; });
});
after(async () => { await h.close(); });
const as = <T = Reply>(work: () => Promise<unknown>) => runAs(agent, work) as Promise<T>;
const click = (id: number, selector: string) => as(() => h.runtime.act({ page: id, kind: 'click', selector }));
const look = (id: number) => as(() => h.runtime.snapshot(id));

test('a click on a link that needs an app says so and names the scheme, however the page asks for it', async () => {
  for (const how of ['#link', '#script', '#tab', '#window', '#frame', '#form', '#redirect', '#intent']) {
    // A tab for each: Chrome on Linux cannot know whether there is a program, asks over the tab, and takes no more clicks in it.
    const { id, page } = await h.open('/');
    const reply = await click(id, how);
    assert.equal(reply.outcome, 'observed', how);
    assert.equal(reply.appLink?.scheme, how === '#intent' ? 'intent' : 'wmtest-shop', how);
    assert.match(reply.appLink!.note, /Do not repeat/, how);
    if (how !== '#intent') assert.equal(new URL(reply.appLink!.url).searchParams.get('token'), '***', how);
    assert.ok(!JSON.stringify(reply).includes(SECRET), `${how}: a token of the address stays out`);
    assert.equal(page.url(), `${h.base}/`, how);
    assert.equal((await look(id)).appLink, undefined, `${how}: told once`);
  }
  // Where Waymark kept the page from asking, the tab goes on as before.
  const { id, page } = await h.open('/');
  await click(id, '#link');
  await click(id, '#plain');
  assert.equal(await page.locator('#said').textContent(), 'pressed ');
});

test('ordinary clicks are as before', async () => {
  const { id } = await h.open('/');
  for (const [how, outcome] of [['#nothing', 'sent'], ['#void', 'sent'], ['#plain', 'observed'], ['#other', 'observed']]) {
    const reply = await click(id, how);
    assert.deepEqual([reply.outcome, reply.appLink], [outcome, undefined], how);
  }
});

test('a page that tries the app and then goes on by itself is where it went', async () => {
  const { id } = await h.open('/'), reply = await click(id, '#web');
  assert.deepEqual([reply.outcome, reply.after?.url], ['observed', `${h.base}/other`]);
});

test('a jump that comes later is told of in the next reply, and does not count for the click before it', async () => {
  const { id, page } = await h.open('/');
  assert.equal((await click(id, '#late')).appLink, undefined);
  await page.waitForTimeout(1500);
  assert.equal((await look(id)).appLink?.scheme, 'wmtest-shop');

  const tab = await h.open('/jumps-late');
  await tab.page.waitForTimeout(1900);
  assert.equal((await look(tab.id)).appLink?.scheme, 'wmtest-shop', 'by the page itself');
});

test('a press that no act has announced goes where it leads, also right after an act', async () => {
  const { id, page } = await h.open('/');
  assert.equal((await click(id, '#link')).appLink?.scheme, 'wmtest-shop');
  const went: string[] = [], box = (await page.locator('#link').boundingBox())!;
  page.on('request', request => { went.push(request.url()); });
  await click(id, '#link');
  assert.deepEqual(went, [], 'the browser is not asked for an agent');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  assert.deepEqual(went, [APP]);
});

test('a page that jumps as it opens says so with the page, and an address that leads to an app fails by name', async () => {
  const { id, page } = await h.open('/'), begun = Date.now();
  const reply = await as(() => h.runtime.navigateAction(id, 'url', `${h.base}/jumps`));
  assert.deepEqual([reply.url, reply.outcome, reply.appLink?.scheme], [`${h.base}/jumps`, 'complete', 'wmtest-shop']);
  assert.ok(Date.now() - begun < 5000, `after ${Date.now() - begun} ms`);
  const opened = await as(() => h.runtime.tabs('new', undefined, `${h.base}/jumps`));
  assert.equal(opened.appLink?.scheme, 'wmtest-shop', 'a new tab');
  await assert.rejects(as(() => h.runtime.navigateAction(id, 'url', `${h.base}/redirect`)), (error: WaymarkError) => {
    assert.equal(error.code, 'NAVIGATION_FAILED');
    assert.match(error.message, /wmtest-shop:/);
    assert.equal((error.data.appLink as Reply['appLink'])?.scheme, 'wmtest-shop');
    return true;
  });
  assert.equal(page.url(), `${h.base}/jumps`);
});
