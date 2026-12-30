import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// A frame of another origin has a process of its own. It can hang while the page around it answers as ever, and the act
// that works in it then waited for good. A page that crashed was told as "This tab is closing", an act in it as done.
let h: PerceptionHarness, crash: () => void = () => undefined;
before(async () => {
  h = await perceptionHarness(({ url }) => {
    const { pathname, search } = new URL(url, 'http://x');
    if (pathname === '/crash') crash();
    if (pathname === '/outer') return { html: `<body><button>Outside</button><iframe src="${h.otherSite}/inner${search}"></iframe></body>` };
    return { html: `<title>in</title><body><input id="code" aria-label="Code"><button>Go</button><script>addEventListener('keydown', () => { if (location.search === '?hang') for (;;); if (location.search === '?crash') fetch('/crash'); });</script></body>` };
  }, config => { config.browser.actionTimeoutMs = 1000; });
});
after(async () => { await h.close(); });

type Told = Error & { code?: string; data?: Record<string, unknown> };
const caught = (work: Promise<unknown>): Promise<Told> => work.then(value => { throw new Error(`No error: ${JSON.stringify(value)}`); }, error => error);

test('an act in a frame that hangs ends with what is known, and the page goes on', { timeout: 60_000 }, async () => {
  const { id } = await h.open('/outer?hang'), began = Date.now();
  const error = await caught(h.runtime.act({ page: id, kind: 'fill', selector: '#code', frame: 1, value: 'hello' } as never));
  assert.equal(error.code, 'TIMEOUT');
  assert.match(error.message, /The frame has not answered for 3 s.*Part of the input was sent/);
  assert.ok(Date.now() - began < 15_000);
  const { ok } = await h.runtime.act({ page: id, kind: 'click', text: 'Outside' } as never) as { ok: boolean };
  assert.equal(ok, true, 'the page itself answers as ever');
  await h.runtime.tabs('close', id);
});

test('a page that crashes under an act is told as crashed, and so is its tab afterwards', { timeout: 60_000 }, async () => {
  for (const act of [{ kind: 'press', key: 'Enter', selector: '#code' }, { kind: 'fill', selector: '#code', value: 'hello' }]) {
    const { id, page } = await h.open('/plain?crash'), cdp = await page.context().newCDPSession(page);
    crash = () => { void cdp.send('Page.crash' as never).catch(() => undefined); };
    const error = await caught(h.runtime.act({ page: id, ...act } as never));
    assert.equal(error.code, 'PAGE_CLOSED', `${act.kind}: ${error.message}`);
    assert.match(error.message, /The page crashed.*input was sent before that/);
    assert.equal(error.data?.outcome, 'unknown');
    const next = await caught(h.runtime.snapshot(id));
    assert.match(next.message, /crashed/, 'the next call hears it too');
    assert.match(String(next.data?.hint ?? next.message), /navigate|Open its address again/);
  }
});
