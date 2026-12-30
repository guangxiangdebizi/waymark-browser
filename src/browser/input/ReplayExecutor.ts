import type { CDPSession, Page } from 'playwright-core';
import type { ManualSample } from '../../core/manualInput.js';
import { waitUntil, type LiveContact } from './LiveContact.js';
import { keyboardFollowsFocus } from './phoneKeyboard.js';
import { swipe } from './TouchExecutor.js';
import { answered } from '../../capabilities/execution/answered.js';
import { enterText, keyDown, keyUp, press } from '../../capabilities/execution/CdpExecutor.js';

type Pointer = Extract<ManualSample, { pointerId: number }>;
type Key = Extract<ManualSample, { code: string }>;
type Size = { width: number; height: number };

/**
 * Presses this close together are a double click, as Windows has it unless someone changed it: 500 ms and 4 px. DevTools
 * does not count clicks of a mouse; whoever sends them has to say which one of a row it is. (It does count taps.)
 */
const DOUBLE_CLICK = { ms: 500, px: 4 };
/** Each click is a message of its own, which may take a while. Longer than this and they were not meant as one. */
const DELIVERY_MS = 1000;
interface Press { t: number; at: number; x: number; y: number; count: number }
const presses = new WeakMap<Page, Press>();

function countPress(page: Page, x: number, y: number, t: number): number {
  const last = presses.get(page), at = performance.now();
  const again = last && t >= last.t && t - last.t <= DOUBLE_CLICK.ms && at - last.at <= DELIVERY_MS && Math.hypot(x - last.x, y - last.y) <= DOUBLE_CLICK.px;
  const count = again ? last.count + 1 : 1;
  presses.set(page, { t, at, x, y, count });
  return count;
}

const SHIFT = 8;
/**
 * A key as the person pressed it. Playwright knows keys by what an American keyboard writes: it made the right Shift the
 * left one, the 1 of the number pad the 1 above the letters, and the A of a French keyboard the Q of its place.
 */
function pressKey(page: Page, cdp: CDPSession, { type, key, code, keyCode }: Key, shift: boolean, repeat: boolean) {
  const text = type === 'keydown' ? key.length === 1 ? key : key === 'Enter' ? '\r' : undefined : undefined, numpad = code.startsWith('Numpad');
  const location = /^(?:Shift|Control|Alt|Meta)(Left|Right)$/.exec(code)?.[1];
  return answered(page, cdp.send('Input.dispatchKeyEvent', {
    type: type === 'keyup' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers: shift ? SHIFT : 0,
    ...(text ? { text, unmodifiedText: text } : {}), ...(numpad ? { isKeypad: true, location: 3 } : location ? { location: location === 'Left' ? 1 : 2 } : {}), ...(repeat ? { autoRepeat: true } : {})
  }));
}

export async function scheduled(samples: ManualSample[], send: (s: ManualSample) => Promise<void>,
  now = () => performance.now(), sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))) {
  const origin = now() - samples[0].t;
  for (const s of samples) {
    const remaining = origin + s.t - now();
    if (remaining > 0) await sleep(remaining);
    await send(s);
  }
}

function pointer(page: Page, cdp: CDPSession, s: Pointer, size: Size, touch: boolean, timestamp?: number) {
  const x = s.rx * (size.width - 1), y = s.ry * (size.height - 1);
  const down = s.type === 'pointerdown', up = s.type === 'pointerup';
  if (touch) {
    return answered(page, cdp.send('Input.dispatchTouchEvent', { type: down ? 'touchStart' : up ? 'touchEnd' : 'touchMove',
      timestamp, touchPoints: up ? [] : [{ x, y, force: s.pressure, id: s.pointerId }] }));
  }
  const clickCount = down ? countPress(page, x, y, s.t) : up ? presses.get(page)?.count ?? 1 : 0;
  return answered(page, cdp.send('Input.dispatchMouseEvent', {
    type: down ? 'mousePressed' : up ? 'mouseReleased' : 'mouseMoved', x, y, force: s.pressure, buttons: s.buttons,
    timestamp, button: s.buttons || up ? 'left' : 'none', clickCount
  }));
}

async function release(page: Page, cdp: CDPSession, touch: boolean) {
  if (touch) await answered(page, cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }));
  else await answered(page, cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: -1, y: -1, button: 'left', buttons: 0
  }));
}

/** Keep the page lane and the CDP session until release, even between chunks. */
export async function replayContact(page: Page, stream: LiveContact, touch: boolean, session?: CDPSession) {
  const { signal } = stream.abort;
  signal.throwIfAborted();
  const cdp = session ?? await page.context().newCDPSession(page);
  let pressed = false, releasing: Promise<void> | undefined;
  const inflight = new Set<Promise<void>>();
  const cancel = () => {
    if (pressed) releasing ??= release(page, cdp, touch).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel);
  try {
    const { cssVisualViewport: v } = await cdp.send('Page.getLayoutMetrics');
    const size = { width: v.clientWidth * v.scale, height: v.clientHeight * v.scale };
    for (;;) {
      const s = await stream.next();
      if (s.type === 'pointerdown') stream.press();
      else await waitUntil(stream.due(s), signal);
      // Late by more than a frame on a busy computer: the rest moves back too, so a backlog is never drained at once.
      const now = performance.now();
      if (!stream.valid() || (s.type !== 'pointerdown' && now > stream.due(s) + 16 && !stream.slip(s, now))) throw new Error('Contact deadline expired');
      // CDP preserves wire order. Waiting for each compositor acknowledgement
      // would consume the next sample's time on a busy tab.
      pressed = s.type !== 'pointerup';
      const timestamp = (performance.timeOrigin + (s.type === 'pointerdown' ? now : stream.due(s))) / 1000;
      const ack: Promise<void> = pointer(page, cdp, s, size, touch, timestamp).then(() => { stream.delivered++; }, () => {
        if (s.type === 'pointerup') pressed = true;
        stream.stop();
      }).finally(() => inflight.delete(ack));
      inflight.add(ack);
      if (s.type === 'pointerup') {
        await Promise.all(inflight);
        signal.throwIfAborted();
        await keyboardFollowsFocus(page, 'person');
        return;
      }
      if (inflight.size > 32) throw new Error('Target stopped acknowledging input');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    await releasing;
    if (!session) await cdp.detach().catch(() => undefined);
  }
}

/**
 * Called only with a validated, complete batch. No generated moves, holds or retries. A touch profile gets a finger
 * whatever the person holds: at a computer their mouse press is a touch, its wheel a swipe, and moving it touches nothing.
 */
export async function replay(page: Page, samples: ManualSample[], touchProfile: boolean, session?: CDPSession, signal?: AbortSignal) {
  const cdp = session ?? await page.context().newCDPSession(page);
  const held = new Map<string, Key>();
  const state: { contact?: Pointer } = {};
  try {
    const { cssVisualViewport: v } = await cdp.send('Page.getLayoutMetrics');
    const size = { width: v.clientWidth * v.scale, height: v.clientHeight * v.scale };
    await scheduled(samples, async s => {
      signal?.throwIfAborted();
      if ('pointerId' in s) {
        if (touchProfile && !s.buttons && s.type !== 'pointerup') return;
        state.contact = s;
        await pointer(page, cdp, s, size, touchProfile);
        if (!s.buttons) state.contact = undefined;
      } else if ('code' in s) {
        const id = s.code || s.key, down = held.get(id);
        if (s.type === 'keydown') held.set(id, s);
        else held.delete(id);
        const shift = [...held.values()].some(({ key }) => key === 'Shift');
        if (s.code && s.keyCode) await pressKey(page, cdp, s, shift, Boolean(down) && s.type === 'keydown');
        // A sender that does not name the place of the key gets the one it has on an American keyboard.
        else if (s.type === 'keydown') await keyDown(page, s.key);
        else await keyUp(page, down!.key);
      } else if (s.type === 'wheel' && touchProfile) {
        await swipe(page, s.dx, s.dy, { x: s.rx * size.width, y: s.ry * size.height });
      } else if (s.type === 'wheel') {
        await answered(page, cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: s.rx * size.width, y: s.ry * size.height, deltaX: s.dx, deltaY: s.dy }));
      } else if (s.type === 'command') await press(page, s.key);
      else if ('text' in s) {
        await enterText(page, s.text, { session: cdp, ...(s.type === 'composition' ? { composed: true } : {}) });
      }
    });
    await keyboardFollowsFocus(page, 'person');
  } finally {
    for (const key of held.values()) await (key.code && key.keyCode ? pressKey(page, cdp, { ...key, type: 'keyup' }, false, false) : keyUp(page, key.key)).catch(() => undefined);
    if (state.contact) await release(page, cdp, touchProfile).catch(() => undefined);
    if (!session) await cdp.detach().catch(() => undefined);
  }
}
