import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test, { after, before } from 'node:test';
import { identify, runAs, type Actor } from '../src/audit/Actor.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';
import type { BatchResult } from '../src/browser/Batch.js';
import type { PacingModel } from '../src/core/options.js';
import type { WaymarkError } from '../src/errors.js';
import { perceptionHarness, refOf, type PerceptionHarness } from './fixtures/perception.js';

const FORM = `<title>Form</title><body><p>${'Filler text that pushes the counter out of the first part of the page. '.repeat(30)}</p>
<button id="add">Add</button><button id="dead">Does nothing</button><input id="box" type="checkbox" aria-label="Subscribe"><b id="n"></b>
<input id="one" aria-label="One"><input id="two" aria-label="Two"><textarea id="long" aria-label="Long"></textarea>
<script>
window.clicks = 0; window.marks = 0; window.keys = 0;
document.getElementById('add').onclick = e => { clicks++; e.target.textContent = 'Add (' + clicks + ')'; };
document.addEventListener('keydown', () => { keys++; });
new MutationObserver(list => { marks += list.length; }).observe(document, { subtree: true, attributes: true });
</script></body>`;
const agent = { agent: 'reader', source: 'declared', transport: 'mcp-http', session: 'reader' } as Actor;
const LATE = 450; // how much later than its deadline an answer may come

let h: PerceptionHarness, state: RuntimeState, slow: Server, captures = 0;
const pace: { ms: number } = { ms: 0 };
before(async () => {
  slow = createServer((req, res) => { // /never does not answer; /half sends a page whose script never comes
    if (req.url !== '/half') return;
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Half</title><p>Shown</p><script src="/never"></script><p>Not yet</p>');
  });
  await new Promise<void>(done => slow.listen(0, '127.0.0.1', done));
  h = await perceptionHarness({ '/form': FORM });
  state = (h.runtime as unknown as { s: RuntimeState }).s;
  state.pacing = { manifest: { ...state.pacing.manifest, id: 'action.pacing.test' }, delay: () => pace.ms, invoke: async () => pace.ms } satisfies PacingModel;
  const capture = state.ops.capture, changes = state.ops.changes;
  state.ops.capture = (...args) => { captures++; return capture(...args); };
  state.ops.changes = (...args) => { captures++; return changes(...args); };
});
after(async () => { await h.close(); slow.closeAllConnections(); slow.close(); });
const slowSite = () => `http://127.0.0.1:${(slow.address() as { port: number }).port}`;

async function timed(work: () => Promise<unknown>) {
  const start = Date.now();
  const error = await work().then(value => ({ code: 'ok', message: JSON.stringify(value), data: {} }), (failure: WaymarkError) => failure);
  return { ms: Date.now() - start, code: error.code, data: error.data as Record<string, unknown>, message: error.message };
}
async function form() {
  const { id, page } = await h.open('/form');
  const text = (await h.runtime.snapshot(id)).text;
  return { id, page, ref: (name: RegExp) => refOf(text, name), read: (source: string) => page.evaluate(source) };
}

test('#154: changes: false takes no capture and writes no refs after the action; the default reply is as before', async () => {
  const { id, ref, read } = await form();
  await read('marks = 0');
  captures = 0;
  const quiet = await h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), changes: false }) as { ok: boolean; changes?: unknown };
  assert.deepEqual([quiet.ok, quiet.changes, captures, await read('marks')], [true, undefined, 0, 0]);
  const usual = await h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/) }) as { changes?: { changed?: string[] } };
  assert.equal(captures, 1);
  assert.match(String(usual.changes?.changed), /Add \(2\)/);
});

test('#154: the loop guard sees progress without changes, and still halts what does nothing', async () => {
  await runAs(agent, async () => {
    const { id, ref, read } = await form();
    captures = 0;
    for (let i = 0; i < 6; i++) await h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), changes: false });
    for (let i = 0; i < 6; i++) await h.runtime.act({ page: id, kind: 'click', ref: ref(/"Subscribe"/), changes: false });
    assert.deepEqual([await read('clicks'), captures], [6, 0]);
    const codes: string[] = [];
    for (let i = 0; i < 6; i++) codes.push((await timed(() => h.runtime.act({ page: id, kind: 'click', ref: ref(/"Does nothing"/), changes: false }))).code);
    assert.deepEqual(codes, ['ok', 'ok', 'ok', 'ok', 'ok', 'LOOP_DETECTED'], 'the first one moves the focus');
  });
});

test('#154: a connection can ask for replies without changes, and a call can ask for them back', async () => {
  assert.equal(identify({ query: { changes: 'off' } }).replyChanges, false);
  assert.equal(identify({ headers: { 'x-waymark-changes': 'off' } }).replyChanges, false);
  assert.equal(identify({ query: {} }).replyChanges, undefined);
  const { id, ref } = await form();
  await runAs({ ...agent, replyChanges: false }, async () => {
    captures = 0;
    assert.equal((await h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/) }) as { changes?: unknown }).changes, undefined);
    assert.equal(captures, 0);
    assert.ok((await h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), changes: true }) as { changes?: unknown }).changes);
  });
});

test('#154: an action whose time ends before the click sends nothing', async () => {
  const { id, ref, read } = await form();
  pace.ms = 5000;
  try {
    for (const limit of [() => ({ deadlineMs: 300 }), () => ({ deadlineAt: Date.now() + 300 })]) {
      const end = await timed(() => h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), ...limit() }));
      assert.deepEqual([end.code, end.data.deadline, end.data.dispatched], ['TIMEOUT', true, 'none'], end.message);
      assert.ok(end.ms >= 250 && end.ms < 300 + LATE, `answered after ${end.ms} ms`);
    }
  } finally { pace.ms = 0; }
  await new Promise(done => setTimeout(done, 600));
  assert.equal(await read('clicks'), 0, 'nothing follows later either');
  assert.equal((await timed(() => h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), deadlineMs: 0 }))).data.dispatched, 'none');
});

test('#154: a click that went out before the time was up is reported as sent', async () => {
  const { id, ref, read } = await form(), settle = state.config.browser.settleMs;
  state.config.browser.settleMs = 3000;
  try {
    const end = await timed(() => h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), deadlineMs: 1500 }));
    assert.deepEqual([end.code, end.data.dispatched, end.data.clicks], ['TIMEOUT', 'all', 1], end.message);
    assert.ok(end.ms < 1500 + LATE, `answered after ${end.ms} ms`);
  } finally { state.config.browser.settleMs = settle; }
  assert.equal(await read('clicks'), 1);
});

test('#154: a fill stops where its time ends and says how many fields were done', async () => {
  const { id, ref, read } = await form();
  const end = await timed(() => h.runtime.act({ page: id, kind: 'fill', speed: 'slow', deadlineMs: 2500, fields: [{ ref: ref(/"One"/), value: 'a' }, { ref: ref(/"Two"/), value: 'slow text '.repeat(30) }] }));
  assert.deepEqual([end.code, end.data.dispatched, end.data.fieldsDone], ['TIMEOUT', 'part', 1], end.message);
  assert.ok(end.ms < 2500 + LATE, `answered after ${end.ms} ms`);
  const typed = await read(`document.getElementById('two').value.length`);
  await new Promise(done => setTimeout(done, 500));
  assert.equal(await read(`document.getElementById('two').value.length`), typed, 'no key follows');
});

test('#154: the fast keyboard stops at the deadline too', async () => {
  const { id, ref, read } = await form();
  state.config.browser.fastInputSites = ['127.0.0.1'];
  try { assert.equal((await timed(() => h.runtime.act({ page: id, kind: 'type', ref: ref(/"Long"/), value: 'x'.repeat(3000), deadlineMs: 1500 }))).code, 'TIMEOUT'); }
  finally { state.config.browser.fastInputSites = []; }
  const typed = await read(`document.getElementById('long').value.length`) as number;
  await new Promise(done => setTimeout(done, 400));
  assert.ok(typed < 3000 && await read(`document.getElementById('long').value.length`) === typed, `${typed} characters`);
});

test('#154: a page that does not answer cannot hold the call', async () => {
  const { id, ref, read } = await form();
  void read('(() => { const end = Date.now() + 2500; while (Date.now() < end); })()').catch(() => undefined);
  const end = await timed(() => h.runtime.act({ page: id, kind: 'click', ref: ref(/"Add"/), deadlineMs: 400 }));
  assert.equal(end.code, 'TIMEOUT');
  assert.ok(end.ms < 400 + LATE, `answered after ${end.ms} ms`);
  assert.equal(end.data.dispatched, 'none');
  await new Promise(done => setTimeout(done, 2800));
  assert.equal(await read('clicks'), 0);
});

test('#154: a batch ends at its deadline, names the step and starts no other', async () => {
  const { id, read } = await form(), start = Date.now();
  const result = await h.runtime.batch({ page: id, deadlineMs: 2500, stopOnFailure: false, steps: [{ kind: 'click', selector: '#add' }, { kind: 'wait', ms: 5000 }, { kind: 'click', selector: '#add' }] }) as BatchResult;
  assert.ok(Date.now() - start < 2500 + LATE);
  assert.deepEqual([result.ok, result.completed, result.stoppedAt], [false, 1, 1]);
  assert.deepEqual(result.steps.map(step => [step.kind, step.ok, step.code, step.dispatched]), [['click', true, undefined, undefined], ['wait', false, 'TIMEOUT', 'none']]);
  assert.equal(await read('clicks'), 1);
});

test('#154: a wait that the deadline cut short is no wait that is over, also when the browser counts a little faster', async t => {
  const { id, page } = await form(), real = page.waitForTimeout.bind(page);
  t.mock.method(page, 'waitForTimeout', (ms: number) => real(Math.max(1, ms - 6)));
  for (let round = 0; round < 3; round++) {
    const end = await timed(() => h.runtime.wait(id, { kind: 'time', value: 5000, deadlineMs: 200 }));
    assert.deepEqual([end.code, end.data.dispatched], ['TIMEOUT', 'none']);
  }
  assert.equal((await h.runtime.wait(id, { kind: 'time', value: 50, deadlineMs: 2000 })).matched, true, 'one that ends in time is over');
});

test('#154: wait and navigate keep to the deadline', async () => {
  const { id, page } = await form();
  for (const spec of [{ kind: 'text', value: 'never there' }, { kind: 'time', value: 5000 }] as const) {
    const end = await timed(() => h.runtime.wait(id, { ...spec, deadlineMs: 300 }));
    assert.deepEqual([end.code, end.data.dispatched], ['TIMEOUT', 'none']);
    assert.ok(end.ms < 300 + LATE, `${spec.kind} answered after ${end.ms} ms`);
  }
  assert.equal((await h.runtime.wait(id, { kind: 'text', value: 'never there', timeout: 100 })).matched, false, 'its own timeout still answers matched: false');
  const url = page.url(), never = await timed(() => h.runtime.navigateAction(id, 'url', `${slowSite()}/never`, { deadlineMs: 700 }));
  assert.deepEqual([never.code, never.data.dispatched, never.data.committed, page.url()], ['TIMEOUT', 'part', false, url]);
  assert.ok(never.ms < 700 + LATE, `navigate answered after ${never.ms} ms`);
  const half = await timed(() => h.runtime.navigateAction(id, 'url', `${slowSite()}/half`, { deadlineMs: 1200 }));
  assert.deepEqual([half.code, half.data.dispatched, half.data.committed], ['TIMEOUT', 'all', true], half.message);
  assert.ok(half.ms < 1200 + LATE, `navigate answered after ${half.ms} ms`);
  const health = (await h.runtime.profilesHealth('default'))[0] as { failures?: unknown };
  assert.doesNotMatch(JSON.stringify(health), /"degraded":true/);
});

test('#154: a malformed deadline is refused', async () => {
  const { id } = await form();
  for (const bad of [{ deadlineMs: -1 }, { deadlineMs: 100, deadlineAt: Date.now() + 100 }, { deadlineAt: 300 }]) {
    assert.equal((await timed(async () => h.runtime.act({ page: id, kind: 'click', selector: '#add', ...bad }))).code, 'USAGE');
  }
});
