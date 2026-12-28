import type { Frame, Page, WebSocket } from 'playwright-core';

/**
 * Pages that drive a live system (issue #162): web terminals, bastion hosts, remote desktops, operations consoles. A
 * stray click, wheel turn or even pointer move there can reach the machine behind the page, and element checks cannot
 * tell, because such pages listen on a container or the document. They are recognised by what they are made of, never
 * by address or product name:
 *  - a terminal surface: a character or pixel screen fed by an invisible keyboard sink, or a large focusable canvas;
 *  - a live session channel: an open WebSocket the page both sends on and receives from.
 */
export type LiveSignal = 'terminal surface' | 'live session channel';

/** Page source: whether this document shows a terminal or remote screen. Open shadow roots are searched too. */
export const TERMINAL_SURFACE = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length && roots.length < 50; i++) for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = (selector) => roots.flatMap(root => Array.from(root.querySelectorAll(selector)));
  const box = (el) => el.getBoundingClientRect();
  const onScreen = (r) => r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  const large = (r) => onScreen(r) && r.width >= 200 && r.height >= 80;
  // Takes keys but shows nothing: transparent, a pixel or two in size, or parked off screen. display:none takes no keys.
  const sink = (el) => {
    if (el.disabled || el.readOnly && el.tagName === 'INPUT') return false;
    const style = getComputedStyle(el), r = box(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return Number(style.opacity) < 0.05 || r.width <= 2 || r.height <= 2 || r.right <= 0 || r.bottom <= 0;
  };
  // Rows of a character grid: a run of equally tall, equally wide lines that follow each other without gaps.
  const grid = (el) => {
    const rows = el.children;
    if (rows.length < 5) return false;
    const first = box(rows[0]);
    if (first.height < 8 || first.height > 60 || first.width < 200) return false;
    let run = 1;
    for (let i = 1, last = first; i < Math.min(rows.length, 12); i++) {
      const r = box(rows[i]);
      if (Math.abs(r.height - first.height) > 1 || Math.abs(r.width - first.width) > 1 || Math.abs(r.top - last.bottom) > 1.5) break;
      run++; last = r;
    }
    return run >= 5;
  };
  const screen = (el) => Array.from(el.querySelectorAll('canvas')).some(c => large(box(c)))
    || [el, ...Array.from(el.querySelectorAll('div,pre,ol,ul,code')).slice(0, 200)].some(part => large(box(part)) && grid(part));
  for (const el of all('textarea,input:not([type]),input[type="text"],[contenteditable=""],[contenteditable="true"]')) {
    if (!sink(el)) continue;
    for (let up = el.parentElement, depth = 0; up && up !== document.body && depth < 6; up = up.parentElement, depth++) if (screen(up)) return true;
  }
  return all('canvas').some(c => {
    const r = box(c);
    return large(r) && r.width * r.height >= innerWidth * innerHeight * 0.4 && Boolean(c.closest('[tabindex]'));
  });
})() ? 'terminal' : 'none'`;

/** A socket this young may still turn out to be a session: until it has, the page is left alone. */
const SOCKET_SETTLE_MS = 5000;
const FRAME_LIMIT = 20;
const FRAME_ANSWER_MS = 1000;

interface Watched {
  /** Sockets that are open now and have carried frames both ways. */
  sessions: Set<WebSocket>;
  /** When the last socket opened that has not carried frames both ways yet. */
  openedAt: number;
  /** The verdict holds while the tab stays on this origin: closing one terminal does not make the console harmless. */
  verdict?: { origin: string; signal: LiveSignal };
}
const watched = new WeakMap<Page, Watched>();

/** Follow a tab's WebSockets from the start. `previous`: the same tab before its connection was restored. */
export function watchSessions(page: Page, previous?: Page): void {
  if (watched.has(page) || typeof page.on !== 'function') return;
  const state: Watched = { sessions: new Set(), openedAt: 0, verdict: previous && watched.get(previous)?.verdict };
  watched.set(page, state);
  page.on('websocket', socket => {
    let sent = false, received = false;
    state.openedAt = Date.now();
    const twoWay = () => {
      if (!sent || !received) return;
      socket.off('framesent', onSent);
      socket.off('framereceived', onReceived);
      if (!socket.isClosed()) state.sessions.add(socket);
    };
    const onSent = () => { sent = true; twoWay(); };
    const onReceived = () => { received = true; twoWay(); };
    socket.on('framesent', onSent);
    socket.on('framereceived', onReceived);
    socket.on('close', () => { state.sessions.delete(socket); });
  });
}

/**
 * Whether the tab drives a live system, looked at now in every frame; a yes stands until the tab leaves the origin.
 * 'unknown': a frame did not answer or a socket just opened. Either may be a session, so the caller waits for now.
 */
export async function liveConsole(page: Page): Promise<{ signal: LiveSignal; first: boolean } | 'unknown' | undefined> {
  const state = watched.get(page) ?? { sessions: new Set<WebSocket>(), openedAt: 0 };
  const origin = originOf(page.url());
  if (state.verdict?.origin === origin) return { signal: state.verdict.signal, first: false };
  const surface = state.sessions.size ? undefined : await terminalSurface(page);
  if (surface === 'none') return Date.now() - state.openedAt < SOCKET_SETTLE_MS ? 'unknown' : undefined;
  if (surface === 'unknown') return 'unknown';
  const signal: LiveSignal = surface ? 'terminal surface' : 'live session channel';
  state.verdict = { origin, signal };
  watched.set(page, state);
  return { signal, first: true };
}

async function terminalSurface(page: Page): Promise<'terminal' | 'none' | 'unknown'> {
  const frames: Array<Page | Frame> = typeof page.frames === 'function' ? page.frames().slice(0, FRAME_LIMIT) : [page];
  const answers = await Promise.all(frames.map(frame => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), FRAME_ANSWER_MS); timer.unref?.(); });
    return Promise.race([frame.evaluate(TERMINAL_SURFACE).catch(() => undefined), late]).finally(() => clearTimeout(timer));
  }));
  return answers.includes('terminal') ? 'terminal' : answers.includes(undefined) ? 'unknown' : 'none';
}

function originOf(url: string): string { try { return new URL(url).origin; } catch { return url; } }
