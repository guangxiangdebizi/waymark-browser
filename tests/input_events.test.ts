import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { pageInput } from '../src/browser/input/device.js';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { replay } from '../src/browser/input/ReplayExecutor.js';
import { enterText, pressShortcut } from '../src/capabilities/execution/CdpExecutor.js';
import { probeRuntime, type Probe, type SeenEvent } from './fixtures/inputProbe.js';
import { inputFaults } from './helpers/inputFaults.js';

// #207: input that is malformed in a way that makes a page work wrongly. Whether it looks like a person is no question here.

const chrome = findEngineExecutable('chrome') ?? findEngineExecutable('chromium', process.env.WAYMARK_CHROME), skip = chrome ? false : 'No Chrome on this host';
const live = { skip, timeout: 120_000 };
let probe: Probe;
before(async () => { if (chrome) probe = await probeRuntime(); });
after(async () => { await probe?.close(); });

type Profile = 'computer' | 'phone' | 'mac';
// The computer fixture follows the host. Only the Mac and phone fixtures choose a platform of their own.
const expectsMac = (profile: Profile) => profile === 'mac' || (profile === 'computer' && process.platform === 'darwin');
async function on(profile: Profile) {
  const tab = await probe.open(profile), { text } = await probe.runtime.snapshot(tab.id);
  const ref = (name: string) => new RegExp(`\\[ref=(e\\d+)\\][^\\n]*"${name}`).exec(text)![1];
  const act = (input: object) => probe.runtime.act({ page: tab.id, ...input } as never);
  const shown = async (id: string) => await tab.page.evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`) as string;
  return { ...tab, ref, act, shown };
}

test('a page that waits for a key to be let go hears of text that no key wrote', live, async () => {
  for (const [profile, value] of [['phone', 'shoes'], ['phone', '鞋子'], ['computer', '鞋子'], ['computer', 'shoes']] as const) {
    const { act, ref, shown } = await on(profile);
    await act({ kind: 'fill', fields: [{ ref: ref('Search'), value }] });
    assert.equal(await shown('hint'), `for ${value}`, `${profile} ${value}`);
  }
});

test('an editor with a text of its own is cleared and written, on a computer and on a phone', live, async () => {
  for (const profile of ['computer', 'phone'] as const) {
    const { act, ref, shown } = await on(profile);
    await act({ kind: 'fill', fields: [{ ref: ref('Model'), value: 'new' }] });
    assert.equal(await shown('model'), 'new', profile);
  }
});

test('on a phone an editor that cannot be cleared is reported, and nothing is added to its old text', live, async () => {
  const { act, ref, page } = await on('phone');
  await assert.rejects(act({ kind: 'fill', fields: [{ ref: ref('Code'), value: 'new' }] }), /refused to clear/);
  assert.doesNotMatch(await page.inputValue('#code'), /new/);
});

test('shortcuts are those of the system the page believes to be on', live, async () => {
  for (const profile of ['computer', 'mac'] as const) {
    const { act, ref, shown, page } = await on(profile);
    assert.equal(/Mac/.test(await page.evaluate('navigator.platform') as string), expectsMac(profile));
    await act({ kind: 'fill', fields: [{ ref: ref('Code'), value: 'new' }] });
    assert.equal(await page.inputValue('#code'), 'new', `${profile}: an editor with keys of its own`);
    // The browser itself still does what the shortcut stands for, whatever computer it runs on.
    await act({ kind: 'fill', fields: [{ ref: ref('Field'), value: 'abc' }] });
    await act({ kind: 'press', ref: ref('Field'), key: 'ControlOrMeta+A', caret: 'keep' });
    await act({ kind: 'press', key: 'Delete' });
    assert.equal(await page.inputValue('#field'), '', `${profile}: a plain field`);
  }
});

test('the check names each kind of malformed input', () => {
  const event = (type: string, more: Partial<SeenEvent> = {}): SeenEvent => ({ type, at: 'save', trusted: true, inside: true, ...more });
  const faults = (events: SeenEvent[], input: 'mouse' | 'touch' = 'mouse', mac = false) => inputFaults(events, { input, mac }).map(({ fault }) => fault);
  const down = event('pointerdown', { pointer: 'mouse' }), up = event('pointerup', { pointer: 'mouse' }), click = event('click');
  const key = (type: string, more: Partial<SeenEvent> = {}) => event(type, { key: 'a', code: 'KeyA', keyCode: 65, ...more });
  assert.deepEqual(faults([down, up, click, key('keydown'), key('keyup')]), []);
  assert.deepEqual(faults([click]), ['CLICK_WITHOUT_PRESS']);
  assert.deepEqual(faults([down, up, event('click', { at: 'more' })]), ['CLICK_WITHOUT_PRESS']);
  assert.deepEqual(faults([event('click', { trusted: false })]), [], 'a script of the page clicked');
  assert.deepEqual(faults([down]), ['NOT_LET_GO']);
  assert.deepEqual(faults([{ ...down, inside: false }, up]), ['BESIDE_ITS_TARGET']);
  assert.deepEqual(faults([down, up], 'touch'), ['OTHER_DEVICE', 'OTHER_DEVICE']);
  assert.deepEqual(faults([event('touchstart')]), ['OTHER_DEVICE']);
  assert.deepEqual(faults([key('keydown', { code: '' }), key('keyup', { code: '' })]), ['KEY_WITHOUT_CODE', 'KEY_WITHOUT_CODE']);
  assert.deepEqual(faults([key('keydown')]), ['KEY_NOT_RELEASED']);
  assert.deepEqual(faults([key('keydown', { mods: 'ctrl' }), key('keyup')], 'mouse', true), ['OTHER_SYSTEM']);
});

test('what an agent and a person at takeover send is well formed, on a computer, a Mac and a phone', live, async t => {
  const file = join(probe.root, 'b.txt');
  writeFileSync(file, 'x');
  for (const profile of ['computer', 'mac', 'phone'] as const) {
    const { id, page, act, ref, events } = await on(profile), touch = pageInput(page) === 'touch';
    const place = await page.evaluate("(() => { const r = document.getElementById('save').getBoundingClientRect(); return { rx: (r.x + r.width / 2) / innerWidth, ry: (r.y + r.height / 2) / innerHeight }; })()") as object;
    const person = (samples: object[]) => probe.runtime.manualInput(id, target => replay(target, samples.map((sample, seq) => ({ ...sample, seq })) as never, touch));
    const pointer = { ...place, pressure: 0.5, pointerId: 1, pointerType: 'mouse' }, key = { key: 'b', code: 'KeyB', keyCode: 66, isComposing: false };
    const ways: Record<string, () => Promise<unknown>> = {
      click: () => act({ kind: 'click', ref: ref('Save') }),
      'click at an offset': () => act({ kind: 'click', ref: ref('Save'), offset: { x: 1, y: 1 } }),
      'right click': () => act({ kind: 'click', ref: ref('Save'), button: 'right' }),
      fill: () => act({ kind: 'fill', fields: [{ ref: ref('Field'), value: 'aB1! \u4e2d' }] }),
      'fill again, fast': () => act({ kind: 'fill', fields: [{ ref: ref('Field'), value: 'c?' }], speed: 'fast' }),
      'type lines': () => act({ kind: 'type', ref: ref('Area'), value: 'a\nb' }),
      'press a key': () => act({ kind: 'press', ref: ref('Field'), key: 'Tab' }),
      // A phone has no key for "all", and this editor heeds no other selection than its own.
      ...(touch ? {} : { 'fill the code editor': () => act({ kind: 'fill', fields: [{ ref: ref('Code'), value: 'x' }] }) }),
      drag: () => act({ kind: 'drag', from: { x: 40, y: 334 }, to: { x: 180, y: 334 } }),
      upload: () => probe.runtime.upload(id, ref('Choose file'), [file]),
      scroll: () => act({ kind: 'scroll', dy: 200 }),
      'a person clicks': () => person([{ ...pointer, type: 'pointerdown', t: 0, buttons: 1 }, { ...pointer, type: 'pointerup', t: 40, buttons: 0 }]),
      'a person types': async () => { await page.focus('#field'); await person([{ ...key, type: 'keydown', t: 0 }, { ...key, type: 'keyup', t: 30 }]); await person([{ type: 'text', text: 'hi', t: 0 }]); await person([{ type: 'composition', text: '\u4f60', t: 0 }]); },
      'a person scrolls': () => person([{ type: 'wheel', rx: 0.5, ry: 0.5, dx: 0, dy: 200, t: 0 }])
    };
    const counts: string[] = [];
    for (const [name, work] of Object.entries(ways)) {
      if (!/scroll/.test(name)) await page.evaluate('scrollTo(0, 0)');
      await events();
      try { await work(); }
      catch (error) {
        if (name === 'upload') t.diagnostic(JSON.stringify({ profile, button: await page.locator('#pick').boundingBox(), events: await events() }));
        throw error;
      }
      // A wheel is answered before the page has it.
      await page.waitForFunction('seen.length > 0', null, { timeout: 5000 });
      await page.waitForTimeout(50);
      const seen = await events();
      assert.deepEqual(inputFaults(seen, { input: touch ? 'touch' : 'mouse', mac: expectsMac(profile) }), [], `${profile}, ${name}`);
      counts.push(`${name} ${seen.length}`);
    }
    t.diagnostic(`${profile}: ${counts.join(', ')}`);
  }
});

test('without a DevTools session text and shortcuts go the way of Playwright', async () => {
  const sent: unknown[] = [];
  const keyboard = Object.fromEntries(['insertText', 'press', 'down', 'up'].map(name => [name, async (...args: unknown[]) => { sent.push([name, ...args]); }]));
  const page = { keyboard, evaluate: async () => 'MacIntel', context: () => ({ newCDPSession: async () => { throw new Error('CDP session is only available in Chromium'); } }) } as never;
  await enterText(page, '\u4e2d\u6587');
  await pressShortcut(page, 'a');
  // Key by key: Playwright's own `press` leaves the modifier down when the key in it fails.
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  assert.deepEqual(sent, [['insertText', '\u4e2d\u6587'], ['down', modifier], ['down', 'a'], ['up', 'a'], ['up', modifier]]);
});
