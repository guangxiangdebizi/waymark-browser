import test from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import { controlsForTakeover, countAxNodes, countPictures, readDeclaredControls } from '../src/browser/declaredControls.js';

// The takeover card's control summary (src/browser/declaredControls.ts). Node shapes are the ones headless Chrome
// returns from Accessibility.getFullAXTree (tests/declared_controls_e2e.ts checks them against a real browser).
const role = (value: string, extra: Record<string, unknown> = {}) => ({ ignored: false, role: { type: 'role', value }, ...extra });
const internal = (value: string, extra: Record<string, unknown> = {}) => ({ ignored: false, role: { type: 'internalRole', value }, ...extra });
const focusable = { properties: [{ name: 'focusable', value: { type: 'booleanOrUndefined', value: true } }] };

test('accessibility nodes: declared roles by the browser name; frame hosts; focusables without a role; nothing guessed', () => {
  const { counts, frames } = countAxNodes([
    internal('RootWebArea', focusable),
    role('slider', focusable), role('slider', focusable), // <input type=range> and role="slider": the same to the browser
    role('checkbox', focusable), role('button', focusable), role('textbox', focusable), role('combobox', focusable),
    role('option', focusable), role('option'), // the items of a select: its combobox is the control
    role('generic', focusable), // <div tabindex=0>
    role('image'), role('generic'), role('StaticText'), internal('Iframe'), internal('Iframe'),
    { ignored: true, role: { type: 'role', value: 'none' } }, { ignored: true, role: { type: 'role', value: 'slider' } }
  ]);
  assert.deepEqual(counts, { controls: { slider: 2, checkbox: 1, button: 1, textbox: 1, combobox: 1 }, focusableWithoutRole: 1, canvas: 0, images: 0 });
  assert.equal(frames, 2);
  // A page of pictures declares nothing.
  assert.deepEqual(countAxNodes([internal('RootWebArea', focusable), role('image'), { ignored: true, role: { type: 'role', value: 'none' } }]).counts.controls, {});
});

test('rendered canvas and img per frame, from a DOM snapshot (nodes without a layout box do not count)', () => {
  const strings = ['main-frame', 'HTML', 'CANVAS', 'IMG', 'DIV', 'child-frame'];
  const pictures = countPictures({ strings, documents: [
    { frameId: 0, nodes: { nodeName: [1, 2, 3, 3, 4] }, layout: { nodeIndex: [0, 1, 2, 4, 2] } }, // one IMG is not rendered
    { frameId: 5, nodes: { nodeName: [1, 2] }, layout: { nodeIndex: [0, 1] } }
  ] });
  assert.deepEqual([...pictures], [['main-frame', { canvas: 1, images: 1 }], ['child-frame', { canvas: 1, images: 0 }]]);
});

type Reply = unknown | Error | 'hang';
function fakePage(sessions: { main: Record<string, Reply>; frames?: Array<Record<string, Reply> | null>; sessionDelayMs?: Record<string, number> }) {
  const detached: string[] = [];
  const session = (name: string, replies: Record<string, Reply>) => ({
    send: async (method: string, params?: { frameId?: string }) => {
      const reply = replies[params?.frameId ? `${method} ${params.frameId}` : method] ?? replies[method];
      if (reply === 'hang') return await new Promise(() => undefined);
      if (reply instanceof Error) throw reply;
      return reply;
    },
    detach: async () => { detached.push(name); }
  });
  const frames = (sessions.frames ?? []).map((replies, index) => ({ replies, index, isDetached: () => false }));
  const page = {
    isClosed: () => false,
    frames: () => [{ main: true }, ...frames],
    context: () => ({
      newCDPSession: async (target: { main?: boolean; replies?: Record<string, Reply> | null; index?: number }) => {
        const name = target.main || target === page ? 'page' : `frame${target.index}`;
        const delay = sessions.sessionDelayMs?.[name];
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (name === 'page') return session('page', sessions.main);
        if (!target.replies) throw new Error('This frame does not have a separate CDP session, it is a part of the parent frame\'s session');
        return session(name, target.replies);
      }
    })
  };
  return { page: page as unknown as Page, detached };
}
const tree = (id: string, ...children: string[]) => ({ frameTree: { frame: { id }, childFrames: children.map(child => ({ frame: { id: child } })) } });
const ax = (...nodes: unknown[]) => ({ nodes });

test('reading: the document, frames in its process and a frame of another site add up; unreadable frames are counted, not dropped', async () => {
  const { page, detached } = fakePage({
    main: {
      'Page.getFrameTree': tree('M', 'S1', 'S2'), 'DOMSnapshot.captureSnapshot': { strings: ['M', 'CANVAS'], documents: [{ frameId: 0, nodes: { nodeName: [1] }, layout: { nodeIndex: [0] } }] },
      'Accessibility.getFullAXTree M': ax(role('slider', focusable), internal('Iframe'), internal('Iframe'), internal('Iframe')),
      'Accessibility.getFullAXTree S1': ax(role('slider', focusable), role('checkbox', focusable)),
      'Accessibility.getFullAXTree S2': new Error('Frame with the given id was not found')
    },
    // An out-of-process frame of another site: its own session, its own tree. A same-process frame has none (null).
    frames: [null, null, { 'Page.getFrameTree': tree('X'), 'DOMSnapshot.captureSnapshot': {}, 'Accessibility.getFullAXTree': ax(role('button', focusable)) }]
  });
  const result = await readDeclaredControls(page);
  assert.equal(result.available, true);
  if (!result.available) return;
  assert.deepEqual(result.main, { controls: { slider: 1 }, focusableWithoutRole: 0, canvas: 1, images: 0 });
  assert.deepEqual(result.subdocuments, { controls: { slider: 1, checkbox: 1, button: 1 }, focusableWithoutRole: 0, canvas: 0, images: 0, found: 3, read: 2, unreadable: 1 });
  assert.deepEqual(detached.sort(), ['frame2', 'page'], 'every session is detached');
});

test('reading never hangs and never throws: a slow frame is unreadable, an unreadable document is unavailable', async () => {
  const slow = fakePage({ main: { 'Page.getFrameTree': tree('M', 'S'), 'DOMSnapshot.captureSnapshot': 'hang', 'Accessibility.getFullAXTree M': ax(role('button')), 'Accessibility.getFullAXTree S': 'hang' } });
  const started = Date.now();
  const result = await readDeclaredControls(slow.page, 300);
  assert.ok(Date.now() - started < 2000);
  // The snapshot timed out, so canvas and img are unknown and the budget is spent: not read, rather than "nothing there".
  assert.deepEqual({ ...result, readAt: '' }, { available: false, readAt: '', reason: 'not_readable' });

  const partial = fakePage({ main: { 'Page.getFrameTree': tree('M', 'S'), 'DOMSnapshot.captureSnapshot': {}, 'Accessibility.getFullAXTree M': ax(role('button'), internal('Iframe')), 'Accessibility.getFullAXTree S': 'hang' } });
  const read = await readDeclaredControls(partial.page, 300);
  assert.equal(read.available, true);
  if (read.available) assert.deepEqual([read.main.controls, read.subdocuments.found, read.subdocuments.read, read.subdocuments.unreadable], [{ button: 1 }, 1, 0, 1]);

  const broken = fakePage({ main: { 'Page.getFrameTree': tree('M'), 'DOMSnapshot.captureSnapshot': {}, 'Accessibility.getFullAXTree': new Error('Target closed') } });
  assert.deepEqual({ ...(await readDeclaredControls(broken.page)), readAt: '' }, { available: false, readAt: '', reason: 'not_readable' });
  const closed = { isClosed: () => true } as unknown as Page;
  assert.deepEqual({ ...(await readDeclaredControls(closed)), readAt: '' }, { available: false, readAt: '', reason: 'page_closed' });
});

test('a session that arrives after the budget is spent is detached, for the page and for a frame', async () => {
  const replies = { 'Page.getFrameTree': tree('M'), 'DOMSnapshot.captureSnapshot': {}, 'Accessibility.getFullAXTree': ax(role('button')) };
  const lateMain = fakePage({ main: replies, sessionDelayMs: { page: 400 } });
  assert.deepEqual({ ...(await readDeclaredControls(lateMain.page, 100)), readAt: '' }, { available: false, readAt: '', reason: 'not_readable' });
  assert.deepEqual(lateMain.detached, [], 'not yet arrived');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(lateMain.detached, ['page'], 'detached when it arrives');

  const lateFrame = fakePage({ main: replies, frames: [{ ...replies }], sessionDelayMs: { frame0: 400 } });
  // Waiting for the frame spent the budget, so the document is not read either; the page session is detached at once.
  assert.deepEqual({ ...(await readDeclaredControls(lateFrame.page, 100)), readAt: '' }, { available: false, readAt: '', reason: 'not_readable' });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(lateFrame.detached.sort(), ['frame0', 'page']);
});

test('a read that completes after the person handed the job back (or it ended) is discarded', async () => {
  const { page } = fakePage({ main: { 'Page.getFrameTree': tree('M'), 'DOMSnapshot.captureSnapshot': {}, 'Accessibility.getFullAXTree': ax(role('slider', focusable)) } });
  for (const now of ['ai_recovery_required', 'resolved_unverified', 'cancelled', undefined]) {
    const answer = await controlsForTakeover({ status: 'human_takeover', pageId: 3 }, async () => page, () => now);
    assert.equal(answer.status, 409, String(now));
    assert.ok(!('available' in answer.body), String(now));
  }
  // A live job object whose status changes while the page is read.
  const job = { status: 'human_takeover', pageId: 3 };
  const answer = await controlsForTakeover(job, async () => { job.status = 'ai_recovery_required'; return page; });
  assert.equal(answer.status, 409);
});

test('the takeover card only: no reading unless a person holds the job; a lost page is unavailable, not an error', async () => {
  let asked = 0;
  const getPage = async () => { asked++; throw new Error('Tab 3 was closed'); };
  for (const status of ['detected', 'ocr_running', 'ai_recovery_required', 'human_required', 'resolved_unverified', 'failed', 'cancelled']) {
    const answer = await controlsForTakeover({ status, pageId: 3 }, getPage);
    assert.equal(answer.status, 409, status);
  }
  assert.equal(asked, 0, 'the page is not touched outside a takeover');
  const lost = await controlsForTakeover({ status: 'human_takeover', pageId: 3 }, getPage);
  assert.equal(lost.status, 200);
  assert.deepEqual({ ...lost.body, readAt: '' }, { available: false, readAt: '', reason: 'page_closed' });
  const { page } = fakePage({ main: { 'Page.getFrameTree': tree('M'), 'DOMSnapshot.captureSnapshot': {}, 'Accessibility.getFullAXTree': ax(role('slider', focusable)) } });
  const held = await controlsForTakeover({ status: 'human_takeover', pageId: 3 }, async () => page);
  assert.deepEqual((held.body as { main: { controls: object } }).main.controls, { slider: 1 });
});
