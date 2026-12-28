import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { LOCAL_UI_ACTOR, runAs, SYSTEM_ACTOR } from '../src/audit/Actor.js';
import { BackgroundPainting } from '../src/browser/session/BackgroundPainting.js';

// Issue #172: a hidden tab draws at full rate while an agent uses it, and only then. What the drawing does for a page is
// tested in the real app (tests/background_painting_e2e.ts) and in an installed Chrome (tests/parallel_scroll_e2e.ts).
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

function tab(refusals = 0, engine: string | null = 'chromium') {
  const sent: string[] = [], sessions: EventEmitter[] = [];
  let open = 0;
  const page = {
    isClosed: () => false,
    context: () => ({
      browser: () => engine && { browserType: () => ({ name: () => engine }) },
      newCDPSession: async () => {
        open++;
        const session = Object.assign(new EventEmitter(), {
          send: async (method: string, params?: { sessionId?: number }) => {
            if (method === 'Page.startScreencast' && refusals-- > 0) throw new Error('Not attached to an active page');
            sent.push(params?.sessionId === undefined ? method : `${method} ${params.sessionId}`);
          },
          detach: async () => { open--; }
        });
        sessions.push(session);
        return session;
      }
    })
  } as unknown as Page;
  return { page, sent, sessions, open: () => open };
}
function tabs(pages: Record<number, Page>) {
  const busy = new Set<number>();
  return { busy, pages: new Map(Object.entries(pages).map(([id, page]) => [Number(id), page])), waiting: new Set<number>(), held: (id: number) => busy.has(id) };
}

test('#172: a used tab is captured once, its pictures are answered, and it rests some time after the last use', async () => {
  const one = tab(), state = tabs({ 1: one.page }), painting = new BackgroundPainting(state, 120);
  painting.use(1); painting.use(1);
  await sleep(20);
  assert.deepEqual([one.sent, one.open()], [['Page.startScreencast'], 1]);
  one.sessions[0].emit('Page.screencastFrame', { sessionId: 7 });
  await sleep(60);
  painting.use(1); // within the time: the same capture goes on
  await sleep(80);
  assert.deepEqual([one.sent, one.open()], [['Page.startScreencast', 'Page.screencastFrameAck 7'], 1]);
  await sleep(120);
  assert.equal(one.open(), 0, 'released after the last use');
  painting.use(1);
  await sleep(10);
  assert.equal(one.open(), 1, 'and captured again with the next one');
  painting.release(1);
  await sleep(0);
  assert.equal(one.open(), 0, 'a closed tab lets go at once');
});

test('#172: one long call keeps the tab drawing beyond that time', async () => {
  const one = tab(), state = tabs({ 1: one.page }), painting = new BackgroundPainting(state, 30);
  state.busy.add(1);
  painting.use(1);
  await sleep(120);
  assert.equal(one.open(), 1);
  state.busy.clear();
  await sleep(60);
  assert.equal(one.open(), 0);
});

test('#172: a tab in the middle of a navigation has nothing to capture yet and is asked again', async () => {
  const one = tab(2), painting = new BackgroundPainting(tabs({ 1: one.page }), 5000);
  painting.use(1);
  await sleep(300);
  assert.deepEqual([one.sent, one.open()], [['Page.startScreencast'], 1], 'the refused sessions are gone');
  painting.release(1);

  const never = tab(Infinity), stopped = new BackgroundPainting(tabs({ 1: never.page }), 40);
  stopped.use(1);
  await sleep(300);
  const tries = never.sessions.length;
  await sleep(300);
  assert.deepEqual([never.sessions.length, never.open()], [tries, 0], 'no more tries once the tab is not used');
});

test('#172: a page object replaced after a restored connection gets a capture of its own', async () => {
  const before = tab(), after = tab(), state = tabs({ 1: before.page }), painting = new BackgroundPainting(state, 5000);
  painting.use(1);
  await sleep(10);
  state.pages.set(1, after.page);
  painting.use(1);
  await sleep(10);
  assert.deepEqual([before.open(), after.open()], [0, 1]);
  painting.release(1);
});

test('#172: not for the person or Waymark itself', async () => {
  const one = tab(), painting = new BackgroundPainting(tabs({ 1: one.page }));
  painting.use(3);
  runAs(LOCAL_UI_ACTOR, () => painting.use(1));
  runAs(SYSTEM_ACTOR, () => painting.use(1));
  await sleep(10);
  assert.equal(one.sessions.length, 0);
});

test('every Chromium is asked, also one of its own profile folder; a browser without DevTools is not asked again and again', async () => {
  const own = tab(0, null), fox = tab(0, 'firefox'), painting = new BackgroundPainting(tabs({ 1: own.page, 2: fox.page }), 5000);
  painting.use(1); painting.use(2);
  await sleep(150);
  assert.deepEqual([own.open(), fox.sessions.length], [1, 0]);
  painting.release(1); painting.release(2);
});
