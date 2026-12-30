import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Page } from 'playwright-core';
import { pageInput, setPageInput } from '../src/browser/input/device.js';
import { replay } from '../src/browser/input/ReplayExecutor.js';
import { executeContact } from '../src/browser/input/TouchExecutor.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { buttonDown, buttonUp, clickPointer, executePlan, wheel } from '../src/capabilities/execution/CdpExecutor.js';
import { planHold, planSwipes, planTap, planTouchDrag } from '../src/capabilities/providers/touchPlan.js';
import { probeRuntime, type Probe } from './fixtures/inputProbe.js';
import type { RuntimeState } from '../src/browser/session/RuntimeState.js';

// #202: one executor for the mouse and keys, one for a finger, one for what a person does in the live view.

test('the plans of a finger are values: down at the first point, along the others, up or taken back', () => {
  assert.deepEqual(planTap({ x: 5, y: 6 }), { kind: 'contact', points: [{ x: 5, y: 6, dt: 0 }], end: 'lift' });
  assert.equal(planHold({ x: 5, y: 6 }).end, 'cancel', 'a hold that is lifted would be a click');
  const drag = planTouchDrag({ x: 0, y: 0 }, { x: 100, y: 0 });
  assert.deepEqual([drag.points[0], drag.points.length, drag.points.at(-1)], [{ x: 0, y: 0, dt: 0 }, 8, { x: 100, y: 0, dt: 96 }]);
  assert.ok(drag.points.slice(1, -1).every(point => point.dt === 16));
  const view = { width: 400, height: 800 };
  for (const [dx, dy] of [[0, 300], [0, -5000], [900, 0], [0, 20_000]]) {
    const swipes = planSwipes(dx, dy, view);
    assert.ok(swipes.every(s => s.points.at(-1)?.dt === 16), 'scrolls keep their original motion');
    assert.ok(swipes.every(({ points }) => points.every(({ x, y }) => x >= 0 && x <= view.width && y >= 0 && y <= view.height)), `${dx},${dy} stays on the screen`);
    const way = swipes.reduce((sum, { points }) => sum + points[0].y - points.at(-1)!.y, 0);
    assert.equal(Math.sign(way), Math.sign(dy), 'the finger goes against the way the page is to scroll');
  }
});

test('an executor refuses a plan for another device, and a page that is operated with another', async () => {
  const sent: string[] = [];
  const page = { mouse: { move: async () => sent.push('move'), down: async () => sent.push('down'), up: async () => sent.push('up'), wheel: async () => sent.push('wheel') }, waitForTimeout: async () => undefined,
    context: () => ({ newCDPSession: async () => ({ send: async (method: string) => sent.push(method), detach: async () => undefined }) }) } as unknown as Page;
  const refused = { code: 'UNSUPPORTED' };
  await assert.rejects(executePlan(page, planTap({ x: 1, y: 1 }) as never), refused);
  await assert.rejects(executeContact(page, planTap({ x: 1, y: 1 })), refused, 'no finger on a computer with a mouse');
  setPageInput(page, 'touch');
  await assert.rejects(executeContact(page, { kind: 'pointer', mode: 'move', points: [] } as never), refused);
  for (const send of [() => executePlan(page, { kind: 'pointer', mode: 'move', points: [{ x: 1, y: 1, dt: 0 }] }), () => clickPointer(page, 1, 1, 0), () => buttonDown(page), () => wheel(page, 0, 100)]) await assert.rejects(send(), refused);
  await buttonUp(page);
  assert.deepEqual(sent, [], 'nothing of a mouse reached the phone, the release after a failure included');
});

const chrome = findEngineExecutable('chrome') ?? findEngineExecutable('chromium', process.env.WAYMARK_CHROME), skip = chrome ? false : 'No Chrome on this host';
const live = { skip, timeout: 120_000 };
let probe: Probe;
before(async () => { if (chrome) probe = await probeRuntime(); });
after(async () => { await probe?.close(); });

test('a phone is tapped where Playwright would click with a mouse: the button of an upload', live, async t => {
  const file = join(probe.root, 'a.txt'), tab = await probe.open('phone');
  writeFileSync(file, 'x');
  assert.equal(await tab.page.locator('#file').isVisible(), false, 'only the button can open the picker');
  const { text } = await probe.runtime.snapshot(tab.id), ref = /\[ref=(e\d+)\] button "Choose file"/.exec(text)?.[1];
  assert.ok(ref, text);
  const state = (probe.runtime as unknown as { s: RuntimeState }).s;
  const drain = state.captureDone.bind(state), selectFiles = state.uploads.select.bind(state.uploads);
  let ready = false;
  t.mock.method(state, 'captureDone', async (page: Page) => {
    await drain(page);
    ready = page === tab.page;
  });
  const select = t.mock.method(state.uploads, 'select', (...args: Parameters<typeof selectFiles>) => {
    assert.ok(ready, 'finish the snapshot capture before measuring the upload button');
    return selectFiles(...args);
  });
  try { await probe.runtime.upload(tab.id, ref, [file]); }
  catch (error) {
    t.diagnostic(JSON.stringify({ button: await tab.page.locator('#pick').boundingBox(), events: await tab.events() }));
    throw error;
  }
  assert.equal(await tab.page.evaluate("document.getElementById('file').files[0].name"), 'a.txt');
  assert.equal(select.mock.callCount(), 1, 'only one attempt to open the picker');
  const seen = await tab.events();
  assert.deepEqual(seen.filter(({ pointer }) => pointer === 'mouse'), []);
  assert.ok(seen.some(({ type, at }) => type === 'touchstart' && at === 'pick'), JSON.stringify(seen));
});

const at = async (page: Page, id: string) => await page.evaluate(`(() => { const r = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { rx: (r.x + r.width / 2) / innerWidth, ry: (r.y + r.height / 2) / innerHeight }; })()`) as { rx: number; ry: number };
/** What the live view sends for one click of the person, at `t` on their clock. */
const click = (place: { rx: number; ry: number }, t: number) => [
  { ...place, type: 'pointerdown', seq: 0, t, buttons: 1, pressure: 0.5, pointerId: 1, pointerType: 'mouse' }, { ...place, type: 'pointerup', seq: 1, t: t + 40, buttons: 0, pressure: 0, pointerId: 1, pointerType: 'mouse' }
] as never;

test('takeover: two quick clicks of a person are a double click, two slow ones or two places are not', live, async () => {
  const tab = await probe.open('computer'), save = await at(tab.page, 'save'), more = await at(tab.page, 'more');
  const details = async (...clicks: Array<[place: { rx: number; ry: number }, t: number]>) => {
    for (const [place, t] of clicks) await probe.runtime.manualInput(tab.id, page => replay(page, click(place, t), false));
    return (await tab.events()).filter(({ type }) => type === 'click' || type === 'dblclick').map(({ type, detail }) => `${type} ${detail}`);
  };
  assert.deepEqual(await details([save, 1000], [save, 1200]), ['click 1', 'click 2', 'dblclick 2']);
  assert.deepEqual(await details([save, 5000], [save, 5900]), ['click 1', 'click 1']);
  assert.deepEqual(await details([save, 9000], [more, 9200]), ['click 1', 'click 1']);
});

test('takeover: a key of the person stays the key it was, whatever their keyboard writes with it', live, async () => {
  const tab = await probe.open('computer');
  await tab.page.focus('#area');
  await tab.events();
  const keys: Array<[key: string, code: string, keyCode: number, location: number]> = [
    ['q', 'KeyA', 81, 0], // a French keyboard
    ['&', 'Digit1', 49, 0], ['1', 'Numpad1', 97, 3], ['Enter', 'NumpadEnter', 13, 3], ['ArrowLeft', 'ArrowLeft', 37, 0], ['Shift', 'ShiftRight', 16, 2]
  ];
  for (const [key, code, keyCode, location] of keys) {
    const one = { key, code, keyCode, isComposing: false };
    await probe.runtime.manualInput(tab.id, page => replay(page, [{ ...one, type: 'keydown', seq: 0, t: 0 }, { ...one, type: 'keyup', seq: 1, t: 30 }] as never, pageInput(page) === 'touch'));
    const seen = (await tab.events()).filter(({ type }) => type === 'keydown' || type === 'keyup');
    assert.deepEqual(seen.map(event => [event.type, event.key, event.code, event.keyCode, event.location]), [['keydown', key, code, keyCode, location], ['keyup', key, code, keyCode, location]]);
  }
  assert.equal(await tab.page.inputValue('#area'), 'q&1\n', 'and it writes what it wrote for them');
  // A capital with Shift held, and a key that repeats.
  const hold = [['keydown', 'Shift', 'ShiftLeft', 16], ['keydown', 'A', 'KeyQ', 65], ['keydown', 'A', 'KeyQ', 65], ['keyup', 'A', 'KeyQ', 65], ['keyup', 'Shift', 'ShiftLeft', 16]];
  await probe.runtime.manualInput(tab.id, page => replay(page, hold.map(([type, key, code, keyCode], seq) => ({ type, key, code, keyCode, isComposing: false, seq, t: seq * 20 })) as never, false));
  const seen = await tab.events();
  assert.deepEqual(seen.filter(({ type }) => type === 'keydown').map(({ code, mods }) => `${code} ${mods}`), ['ShiftLeft shift', 'KeyQ shift', 'KeyQ shift']);
  assert.match(await tab.page.inputValue('#area'), /AA/);
});
