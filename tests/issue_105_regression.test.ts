import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserContext, Frame, Page } from 'playwright-core';
import { evaluateExpect } from '../src/browser/Expect.js';
import { evalInIsolatedWorld } from '../src/browser/perception/isolatedTarget.js';
import { perceptionHarness, refOf } from './fixtures/perception.js';

/** Sessions that look into pages and worlds made for it, counted where Waymark asks Playwright for them. Housekeeping has its own. */
function counted(context: BrowserContext) {
  const seen = { sessions: 0, worlds: 0 }, open = context.newCDPSession.bind(context);
  context.newCDPSession = async (target: Page | Frame) => {
    const session = await open(target), send = session.send.bind(session) as (method: string, params?: unknown) => Promise<unknown>;
    let looks = false;
    session.send = (async (method: string, params?: unknown) => { if (method === 'Page.createIsolatedWorld') seen.worlds++; if (method === 'Runtime.evaluate' && !looks) { looks = true; seen.sessions++; } return await send(method, params); }) as typeof session.send;
    return session;
  };
  return seen;
}

test('#105: an act, and an expect that waits, open no session and make no world of their own; another document costs one world', async () => {
  const h = await perceptionHarness({ '/form': '<title>Form</title><body><label>Name <input id="name"></label><button onclick="document.title=\'Sent\'">Send</button></body>' });
  try {
    const { id, page } = await h.open('/form'), seen = counted(page.context());
    const text = (await h.runtime.snapshot(id)).text;
    await h.runtime.act({ page: id, kind: 'fill', fields: [{ ref: refOf(text, /"Name"/), value: 'Ada' }] });
    await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /"Send"/) }); // from here on it also watches for windows
    const before = { ...seen }, since = () => [seen.sessions - before.sessions, seen.worlds - before.worlds];
    await new Promise(resolve => setTimeout(resolve, 1200)); // the time an agent takes; the session used to be gone by then
    await h.runtime.act({ page: id, kind: 'click', ref: refOf(text, /"Send"/) });
    assert.equal(await page.title(), 'Sent');
    const waited = await evaluateExpect(page, { text: 'never', timeoutMs: 1000 });
    assert.ok(waited.waitedMs >= 900);
    assert.deepEqual(since(), [0, 0], 'sessions, worlds');
    await page.goto(`${h.base}/form`);
    assert.equal((await evaluateExpect(page, { title: 'Form', timeoutMs: 1000 })).passed, true);
    assert.deepEqual(since(), [0, 1], 'sessions, worlds');
  } finally { await h.close(); }
});

test('#105: every frame answers from its own document: in the page\'s process, in another one, and of two that look alike', async () => {
  const h = await perceptionHarness({
    '/top': '<body><p>top</p><iframe src="/in"></iframe><iframe src="OTHER_SITE/out"></iframe><iframe src="/twin"></iframe><iframe src="/twin"></iframe></body>',
    '/in': '<body><p>in process</p></body>', '/out': '<body><p>out of process</p></body>', '/twin': '<body><p>twin</p></body>'
  });
  try {
    const { page } = await h.open('/top');
    const frames = page.frames().slice(1);
    await Promise.all(frames.map((frame, i) => frame.waitForSelector('p').then(p => p!.evaluate((el, n) => { el.textContent += ` ${n}`; }, i))));
    const said = await Promise.all(page.frames().map(frame => evalInIsolatedWorld<string>(page, frame, 'document.querySelector("p").textContent + (globalThis.mine === undefined ? "" : " seen by the page")')));
    assert.deepEqual(said.map(item => item.result), ['top', 'in process 0', 'out of process 1', 'twin 2', 'twin 3']);
    await assert.rejects(evalInIsolatedWorld(page, undefined, 'document.querySelector("!")'), /not a valid selector/);
  } finally { await h.close(); }
});
