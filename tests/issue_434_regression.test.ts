import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { replay } from '../src/browser/input/ReplayExecutor.js';
import { executeContact } from '../src/browser/input/TouchExecutor.js';
import { clickPointer, enterText, press, typeKey } from '../src/capabilities/execution/CdpExecutor.js';
import { setPageInput } from '../src/core/pageInput.js';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// Chromium drops an input event without an answer when the document it is for is just being replaced (#434): the act, or
// the person who had taken over, waited for that answer for ever.

/** A page that answers every input but those `drops` names. */
function dropping(drops: RegExp) {
  const sent: string[] = [], page = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const send = (what: string) => { sent.push(what); return drops.test(what) ? new Promise<void>(() => undefined) : Promise.resolve(); };
  const cdp = { send: async (method: string, { type = '' }: { type?: string } = {}) => method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { clientWidth: 100, clientHeight: 100, scale: 1 } } : await send(`${method.slice(6)} ${type}`.trim()), detach: async () => undefined };
  Object.assign(page, {
    context: () => ({ newCDPSession: async () => cdp }), url: () => 'http://x.test/', evaluate: async () => undefined, waitForTimeout: async () => undefined, frames: () => [],
    keyboard: { down: (key: string) => send(`down ${key}`), up: (key: string) => send(`up ${key}`), insertText: (text: string) => send(`text ${text}`) },
    mouse: { move: () => send('move'), down: () => send('mouse down'), up: () => send('mouse up') }
  });
  return { sent, page: page as unknown as Page };
}
async function within(ms: number, work: () => Promise<unknown>): Promise<void> {
  const began = Date.now();
  let timer: NodeJS.Timeout;
  await Promise.race([work(), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`Still waiting after ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
  assert.ok(Date.now() - began < ms);
}

test('#434 no input is waited for without an end, whoever sends it', { timeout: 60_000 }, async () => {
  const text = dropping(/keyUp/);
  await within(5000, () => enterText(text.page, '6'));
  assert.deepEqual(text.sent, ['dispatchKeyEvent rawKeyDown', 'insertText', 'dispatchKeyEvent keyUp']);
  const keys = dropping(/down k/);
  await within(5000, () => press(keys.page, 'Control+Shift+k'));
  assert.deepEqual(keys.sent, ['down Control', 'down Shift', 'down k', 'up k', 'up Shift', 'up Control'], 'nothing stays held down');
  const typed = dropping(/down 6/);
  await within(5000, () => typeKey(typed.page, '6', 8));
  assert.deepEqual(typed.sent, ['down 6', 'up 6']);
  const click = dropping(/mouse up/);
  await within(5000, () => clickPointer(click.page, 5, 5, 0));
  assert.deepEqual(click.sent, ['move', 'mouse down', 'mouse up']);
  const finger = dropping(/touchEnd/);
  setPageInput(finger.page, 'touch');
  await within(5000, () => executeContact(finger.page, { kind: 'contact', points: [{ x: 5, y: 5, dt: 0 }], end: 'up' } as never));
  const person = dropping(/mouseReleased/), at = { pointerId: 1, pointerType: 'mouse', pressure: 0.5, rx: 0.5, ry: 0.5 };
  await within(8000, () => replay(person.page, [{ ...at, type: 'pointerdown', seq: 0, t: 0, buttons: 1 }, { ...at, type: 'pointerup', seq: 1, t: 5, buttons: 0 }] as never, false));
});

test('#434 a frame that has just been replaced is not waited for as long as a busy page', { timeout: 60_000 }, async () => {
  const { page } = dropping(/down k/);
  await press(page, 'a');
  setTimeout(() => (page as unknown as EventEmitter).emit('framenavigated', {}), 50);
  await within(1500, () => press(page, 'k'));
  assert.equal((page as unknown as EventEmitter).listenerCount('framenavigated'), 1, 'listened to once, however many keys there are');
});

let h: PerceptionHarness;
before(async () => {
  h = await perceptionHarness(({ url }) => {
    const { pathname } = new URL(url, 'http://x');
    if (pathname === '/code') return { html: `<body><iframe src="${h.otherSite}/form"></iframe></body>` };
    if (pathname === '/form') return { html: `<body><form method="post" action="/sent"><input id="code" name="code" maxlength="6"></form><script>const field = document.querySelector('input'); field.addEventListener('input', () => { if (field.value.length === 6) field.form.requestSubmit(); });</script></body>` };
    return { html: `<title>-</title><body><button style="width:200px;height:60px" onclick="document.title = event.ctrlKey ? 'with Control' : 'alone'">Go</button><input id="field"></body>` };
  });
});
after(async () => { await h.close(); });

test('#434 a code form in a frame of another origin that sends itself gets every code once, and every act returns', { timeout: 120_000 }, async () => {
  const codes = Array.from({ length: 24 }, (_, at) => String(100_000 + at)), queue = [...codes];
  await Promise.all([1, 2, 3].map(async () => {
    for (let code: string | undefined; (code = queue.shift());) {
      const { id } = await h.open('/code');
      await within(15_000, () => h.runtime.act({ page: id, kind: 'fill', selector: '#code', frame: 1, value: code, speed: 'instant' } as never));
      await h.runtime.tabs('close', id);
    }
  }));
  assert.deepEqual(h.posts.map(({ body }) => new URLSearchParams(body).get('code')).sort(), codes);
});

test('a key that does not exist leaves no modifier held down for the clicks after it', { timeout: 60_000 }, async () => {
  const { id, page } = await h.open('/plain');
  await assert.rejects(h.runtime.act({ page: id, kind: 'press', key: 'Control+Esc' } as never), /Unknown key: "Esc"/);
  await h.runtime.act({ page: id, kind: 'click', selector: 'button' } as never);
  assert.equal(await page.title(), 'alone');
});
