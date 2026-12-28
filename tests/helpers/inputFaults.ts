import type { SeenEvent } from '../fixtures/inputProbe.js';

/**
 * What is wrong with the input a page got, in the ways that make a page do the wrong thing (#207): a key without its
 * place or number, a click without its press, a press that is never let go, a point beside the control, a mouse on a
 * phone, a shortcut of another system. Whether it looks like a person is not asked: there is no standard for that.
 */
export interface Fault { fault: 'KEY_WITHOUT_CODE' | 'KEY_NOT_RELEASED' | 'CLICK_WITHOUT_PRESS' | 'NOT_LET_GO' | 'BESIDE_ITS_TARGET' | 'OTHER_DEVICE' | 'OTHER_SYSTEM'; event: string; at: string }

export function inputFaults(events: SeenEvent[], page: { input: 'mouse' | 'touch'; mac?: boolean }): Fault[] {
  const faults: Fault[] = [], keys = new Map<string, SeenEvent>();
  const add = (fault: Fault['fault'], { type, at, key }: SeenEvent) => { faults.push({ fault, event: key ? `${type} ${key}` : type, at }); };
  let press: { down?: SeenEvent; up?: SeenEvent } = {};
  // What the page's own scripts do is not our input.
  for (const event of events.filter(({ trusted }) => trusted)) {
    const { type, at, key = '', code, keyCode, mods = '' } = event;
    if (type.startsWith('touch') ? page.input === 'mouse' : event.pointer === 'mouse' || type === 'wheel' ? page.input === 'touch' : false) add('OTHER_DEVICE', event);
    if (type === 'keydown' || type === 'keyup') {
      // 229 says that an input method writes and that no key stands for the text.
      if (!keyCode || !code && keyCode !== 229) add('KEY_WITHOUT_CODE', event);
      if (type === 'keydown') keys.set(code || key, event);
      else if (!keys.delete(code || key)) add('KEY_NOT_RELEASED', event);
      if (type === 'keydown' && /^[a-z]$/i.test(key) && (page.mac ? mods.includes('ctrl') : mods.includes('meta'))) add('OTHER_SYSTEM', event);
    }
    if (type === 'pointerdown') { if (press.down && !press.up) add('NOT_LET_GO', press.down); press = { down: event }; }
    if (type === 'pointerup' || type === 'pointercancel') press.up = event;
    if (type === 'click' && (press.down?.at !== at || press.up?.type !== 'pointerup')) add('CLICK_WITHOUT_PRESS', event);
    if ((type === 'pointerdown' || type === 'click') && !event.inside) add('BESIDE_ITS_TARGET', event);
  }
  if (press.down && !press.up) add('NOT_LET_GO', press.down);
  for (const event of keys.values()) add('KEY_NOT_RELEASED', event);
  return faults;
}
