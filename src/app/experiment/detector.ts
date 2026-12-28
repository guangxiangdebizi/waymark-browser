import type { Rules } from './matrix.js';

/**
 * What the test site makes of a visit. It knows signs that detection scripts are known to look for and nothing about
 * Waymark; its verdict says what a site with these rules would do, not what any real one does (#199).
 */
export type ProbeEvent = [type: string, at: number, ...rest: unknown[]];
export interface Visit {
  look: Record<string, any>;
  events: ProbeEvent[];
  focused: boolean;
  visible: string;
  /** Request headers of the document and of the submission. */
  headers: Record<string, string>;
}
export interface Sign { id: string; about: string; seen: (visit: Visit) => boolean }

const major = (text: unknown) => /Chrome\/(\d+)/.exec(String(text))?.[1];
const moves = (visit: Visit) => visit.events.filter(event => event[0] === 'pointermove') as Array<[string, number, number, number, number]>;
const spread = (list: number[]) => { const mean = list.reduce((a, b) => a + b, 0) / (list.length || 1); return Math.sqrt(list.reduce((sum, x) => sum + (x - mean) ** 2, 0) / (list.length || 1)); };

/** Milliseconds each key was down, and between one key and the next. */
export function keyTimes(events: ProbeEvent[]): { held: number[]; between: number[] } {
  const down = new Map<unknown, number>(), held: number[] = [], between: number[] = [];
  let last: number | undefined;
  for (const [type, at, , code] of events) {
    if (type === 'keydown') { if (last !== undefined) between.push(at - last); last = at; down.set(code, at); }
    if (type === 'keyup' && down.has(code)) { held.push(at - down.get(code)!); down.delete(code); }
  }
  return { held, between };
}

/** The points before each press, one list per press. */
export function ways(events: ProbeEvent[]): Array<Array<{ x: number; y: number; at: number }>> {
  const all: Array<Array<{ x: number; y: number; at: number }>> = [];
  let points: Array<{ x: number; y: number; at: number }> = [];
  for (const [type, at, x, y] of events) {
    if (type === 'pointermove') points.push({ at, x: Number(x), y: Number(y) });
    if (type === 'pointerdown') { all.push(points); points = []; }
  }
  return all;
}
/** The farthest any point lies from the line between the first and the last. */
export function bend(points: Array<{ x: number; y: number }>): number {
  if (points.length < 3) return 0;
  const [a, b] = [points[0], points.at(-1)!], length = Math.hypot(b.x - a.x, b.y - a.y);
  return length < 1 ? 0 : Math.max(...points.map(p => Math.abs((b.y - a.y) * p.x - (b.x - a.x) * p.y + b.x * a.y - b.y * a.x) / length));
}

export const SIGNS: readonly Sign[] = [
  { id: 'runtime-domain', about: 'A console message was read by a DevTools client', seen: ({ look }) => look.runtimeDomain === true },
  { id: 'webdriver', about: 'navigator.webdriver', seen: ({ look }) => look.webdriver === true },
  { id: 'replaced-function', about: 'getParameter prints without its name, as a Proxy does', seen: ({ look }) => Boolean(look.getParameter) && !/^function getParameter\(\)/.test(look.getParameter) },
  { id: 'headless', about: 'HeadlessChrome, or a window without a frame', seen: ({ look, headers }) => /Headless/.test(`${look.userAgent} ${look.worker?.userAgent ?? look.worker?.ua} ${headers['user-agent']} ${headers['sec-ch-ua']}`) },
  { id: 'headers-differ', about: 'Headers and script name another browser or language', seen: ({ look, headers }) => headers['user-agent'] !== look.userAgent || major(headers['user-agent']) !== /"(?:Google Chrome|Chromium|Microsoft Edge)";v="(\d+)"/.exec(headers['sec-ch-ua'] ?? '')?.[1] || !(headers['accept-language'] ?? '').startsWith(String(look.languages).split(',')[0]) },
  { id: 'worker-differs', about: 'A worker says something else than the page', seen: ({ look }) => Boolean(look.worker?.ua) && (look.worker.ua !== look.userAgent || look.worker.cores !== look.cores || look.worker.languages !== look.languages || look.worker.timezone !== look.timezone) },
  { id: 'locale-differs', about: 'Intl formats in another language than the browser prefers', seen: ({ look }) => String(look.locale).split('-')[0] !== String(look.languages).split(/[-,]/)[0] },
  { id: 'window-beyond-screen', about: 'The window is larger than the screen', seen: ({ look }) => { const [w, h] = look.window.split('x').map(Number), [sw, sh] = look.screen.split('x').map(Number); return w > sw + 16 || h > sh + 16; } },
  // Tabs and address take 87 to 96 pixels in Chrome 159 on Windows and 84 in Edge, a bar of bookmarks 33 more; a warning takes 56 or 47.
  { id: 'warning-bar', about: 'A bar such as "unsupported command-line flag" lies between the address and the page', seen: ({ look }) => Number(String(look.frame).split('x')[1]) > (/ Edg\//.test(look.userAgent) ? 120 : 136) },
  { id: 'empty-hints', about: 'The browser knows no version of its system, as when its User-Agent was given at the start', seen: ({ look }) => Boolean(look.brands) && look.platformVersion === '' },
  { id: 'cards-differ', about: 'WebGL and WebGPU name cards of different makers', seen: ({ look }) => { const maker = String(look.webgpu).split(' ')[0]; return Boolean(maker && look.renderer) && !String(look.renderer).toLowerCase().includes(maker); } },
  { id: 'unfocused', about: 'Sent from a page without focus', seen: ({ focused, visible }) => !focused || visible !== 'visible' },
  { id: 'untrusted-input', about: 'Events made by script', seen: ({ events }) => events.some(([type, ...rest]) => type === 'pointerdown' && rest[3] === 0) },
  { id: 'click-without-way', about: 'A press with fewer than three points before it', seen: visit => ways(visit.events).some(points => points.length < 3) },
  { id: 'straight-way', about: 'The pointer went in straight lines only', seen: visit => { const long = ways(visit.events).filter(points => points.length >= 3); return long.length > 0 && long.every(points => bend(points) < 0.5); } },
  { id: 'even-keys', about: 'Keys at an even pace', seen: visit => { const { held, between } = keyTimes(visit.events); return held.length > 5 && spread(held) < 4 && spread(between) < 6; } },
  { id: 'no-input', about: 'Sent without any pointer or key event', seen: visit => !moves(visit).length && !visit.events.some(([type]) => type === 'keydown') }
];

export interface Verdict { status: 200 | 403; challenge: boolean; signs: string[] }
export function judge(visit: Visit, { challengeAt, refuseAt, ignore = [] }: Rules): Verdict {
  const signs = SIGNS.filter(sign => !ignore.includes(sign.id)).filter(sign => { try { return sign.seen(visit); } catch { return false; } }).map(sign => sign.id);
  return { status: signs.length >= refuseAt ? 403 : 200, challenge: signs.length >= challengeAt, signs };
}
