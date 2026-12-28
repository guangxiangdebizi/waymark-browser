import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { withCallSignal } from '../src/core/callSignal.js';
import type { WaymarkError } from '../src/errors.js';
import { installed, netRuntime } from './fixtures/netRuntime.js';

// #284: while a document is on its way, Chrome holds back every question to the page it replaces. A site that takes the
// request and does not answer must not hold up the call, and the reply has to say that the input was sent.
const PAGE = `<!doctype html><title>desk</title><body style="font:20px sans-serif">
<p><a id=link href="/silent?by=link">Open the report</a></p>
<form method=post action="/silent?by=form"><input id=amount name=amount aria-label=Amount><button id=send>Save</button></form>
<p><button id=script type=button onclick="location.href='/silent?by=script'">Go by script</button>
<button id=later type=button onclick="setTimeout(() => { location.href = '/silent?by=later'; }, 600)">Go a little later</button>
<button id=slow type=button onclick="location.href='/slow'">A slow page</button>
<button id=here type=button onclick="n.textContent = ++clicks">Count</button> <b id=n>0</b></p><script>var clicks = 0;</script>`;
async function desk(t: TestContext) {
  const seen: string[] = [], server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    if (req.url!.startsWith('/silent')) return;
    const send = () => { res.setHeader('content-type', 'text/html'); res.end(req.url === '/goes-on' ? '<!doctype html><title>moved</title><p>Moved</p><script>location.href = "/silent?by=page"</script>' : req.url === '/slow' ? '<!doctype html><title>slow</title><p>Here at last</p>' : PAGE); };
    if (req.url === '/slow') setTimeout(send, 2600); else send();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen };
}
const timed = async <T>(work: Promise<T>) => { const from = Date.now(), value = await work.then(reply => ({ reply: reply as any, error: undefined }), (error: WaymarkError) => ({ reply: undefined, error })); return { ...value, ms: Date.now() - from }; };

test('a click that leads to a page that does not answer comes back in time and says that it was sent (#284)', { timeout: 180_000, skip: !installed.length }, async t => {
  const site = await desk(t), { runtime, open } = await netRuntime(t, config => { config.safety = { ...config.safety, mode: 'off' }; });
  const page = await open(site.url), act = (input: object) => timed(runtime.act({ page, kind: 'click', ...input } as never)), home = () => runtime.navigateAction(page, 'url', site.url);
  await act({ selector: '#here' });

  for (const by of ['link', 'form', 'script', 'later']) await t.test(`${by}: with a check, and without one`, async () => {
    const target = { selector: by === 'form' ? '#send' : `#${by}` };
    for (const [expect, most] of [[{ text: 'Saved', timeoutMs: 1500 }, 5500], [undefined, 7000]] as const) {
      await home();
      const before = site.seen.length, { reply, error, ms } = await act({ ...target, ...(expect ? { expect } : {}) });
      assert.equal(error, undefined, error?.message);
      assert.ok(ms < most, `back after ${ms} ms`);
      // Without a check the act may be over before the page begins to go anywhere.
      if (by === 'later' && !expect) break;
      assert.deepEqual([reply.ok, reply.outcome, reply.dispatched, reply.expect?.passed], [true, 'unknown', 'all', expect ? false : undefined]);
      assert.match(reply.waitingFor.url, new RegExp(`/silent\\?by=${by}$`));
      assert.match(reply.outcomeNote, /was sent.*still waiting for http.*before you repeat it/s);
      assert.equal(site.seen.slice(before).filter(line => line.includes(`by=${by}`)).length, 1);
    }
  });

  await t.test('looking at such a tab, or acting on it, says what it waits for and that nothing was sent', async () => {
    await home();
    await act({ selector: '#link' });
    const picture = await timed(runtime.screenshot(page));
    assert.ok(picture.reply?.bytes > 500 && picture.ms < 4000, `a picture can be taken: ${picture.error?.message} ${picture.ms} ms`);
    const waited = await timed(runtime.wait(page, { kind: 'text', value: 'never there', timeout: 1000 }));
    assert.ok(waited.reply?.matched === false && waited.ms < 3000, `a wait keeps to its own time: ${waited.ms} ms`);
    const look = await timed(runtime.read(page)), snapshot = await timed(runtime.snapshot(page)), again = await act({ selector: '#here' });
    for (const [name, { error, ms }] of Object.entries({ look, snapshot, again })) {
      assert.equal(error?.code, 'TIMEOUT', name);
      assert.match(error!.message, /still waiting for http:\S+silent\S* \(\d+ s\)/, name);
      assert.ok(ms < 7000, `${name} took ${ms} ms`);
    }
    assert.match(again.error!.message, /Nothing was sent/);
    assert.equal(again.error!.data.dispatched, 'none');
    const moved = await timed(home());
    assert.ok(!moved.error && moved.ms < 3000, 'another address opens at once');
  });

  await t.test('an address whose page goes on to one that does not answer', async () => {
    const { reply, error, ms } = await timed(runtime.navigateAction(page, 'url', `${site.url}goes-on`));
    assert.ok(ms < 12_000, `${ms} ms ${JSON.stringify(reply)} ${error?.message}`);
    if (error) assert.match(error.message, /still waiting for http:\S+by=page/);
  });

  await t.test('a batch stops at that step', async () => {
    await home();
    const { reply, ms } = await timed(runtime.batch({ page, steps: [{ kind: 'type', selector: '#amount', value: '12' }, { kind: 'click', selector: '#send', expect: { text: 'Saved', timeoutMs: 1000 } }, { kind: 'click', selector: '#here' }] } as never));
    assert.equal(reply.stoppedAt, 1, JSON.stringify(reply));
    assert.deepEqual([reply.ok, reply.stoppedAt, reply.steps[1].outcome, reply.steps[1].dispatched], [false, 1, 'unknown', 'all']);
    assert.match(reply.steps[1].hint, /still waiting for/);
    assert.ok(ms < 8000, `${ms} ms`);
  });

  await t.test('a page that takes its time is waited for, with a check and without one', async () => {
    await home();
    const slow = await act({ selector: '#slow' });
    assert.deepEqual([slow.reply?.outcome, slow.reply?.after.url, slow.reply?.after.title], ['observed', `${site.url}slow`, 'slow']);
    await home();
    const { reply } = await act({ selector: '#slow', expect: { text: 'Here at last', timeoutMs: 4000 } });
    assert.deepEqual([reply.outcome, reply.expect.passed, reply.waitingFor], ['verified', true, undefined]);
  });

  await t.test('a call that is over lets go of the tab', async () => {
    for (const how of ['deadline', 'given up'] as const) {
      await home();
      const call = new AbortController();
      if (how === 'given up') setTimeout(() => call.abort(), 1200);
      const { error, ms } = await withCallSignal(call.signal, () => act({ selector: '#link', expect: { text: 'Saved', timeoutMs: 20_000 }, ...(how === 'deadline' ? { deadlineMs: 1200 } : {}) }));
      assert.ok(error && ms < 2500, `${how}: ${ms} ms`);
      assert.equal(error.data.dispatched, 'all', how);
      assert.equal(error.data.outcome, 'unknown', how);
      await home();
      const next = await act({ selector: '#here' });
      assert.equal(next.error, undefined, `${how}: ${next.error?.message}`);
      assert.equal(await runtime.livePage(page)!.textContent('#n'), '1');
    }
  });
});
