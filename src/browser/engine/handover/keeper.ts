import { timingSafeEqual } from 'node:crypto';
import { rmSync } from 'node:fs';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { host } from '../../../platform.js';
import type { DevicePersona } from '../../persona/PersonaCatalog.js';
import { guardProcess } from '../parentLifeline.js';
import { connectCdp, type CdpWire } from './cdpWire.js';
import { pauseBrowser, type PagePause } from './pagePause.js';
import { processRuns, sameProcess, waitForExit } from './processMark.js';

/**
 * Keeps one browser open between two Waymark processes (#142). A process of its own, started by the one that leaves:
 *
 *   leaving Waymark ── stdin/stdout ──> keeper <── loopback, one-time token ── next Waymark
 *
 * From `ready` on the browser's life hangs on this process: it ends the browser cleanly when nobody took it over in
 * time, and its own watcher ends the browser when this process is killed. The next Waymark claims the browser with the
 * token, attaches to it, presents the identity itself (`yield`), takes over the watch (`release`), and says `done`. If it
 * goes away in between, the browser is closed, because nobody could say any more what its pages see.
 */
export interface KeeperOrder {
  pid: number;
  started: string;
  port: number;
  token: string;
  /** How long to wait for the next Waymark, from the moment the old one left. */
  deadlineMs: number;
  /** The record to delete when the browser is closed from here. */
  record: string;
  /** Set when the browser shows an identity: every page stands still until the next Waymark has applied it. */
  pause?: { persona: DevicePersona };
}
export type KeeperReply = { ready: true; port: number } | { failed: string };
export type KeeperAsk = { do: 'gone' } | { do: 'cancel' };
export type ClaimAsk = { token: string; do: 'claim' | 'yield' | 'release' | 'done' | 'close' };
export type ClaimReply = { ok: true } | { ok: false; error: string };

const CLOSE_MS = 8000;
const HUNG_MS = 60_000;
const FIRST_LINE_LIMIT = 4096;

async function hold(order: KeeperOrder): Promise<{ cdp: CdpWire; paused?: PagePause }> {
  const cdp = await connectCdp(order.port);
  if (!order.pause) return { cdp };
  const paused = await pauseBrowser(cdp, order.pause.persona);
  const running = await paused.settled();
  if (running.length) { await cdp.close(); throw new Error(`one ${running[0].replace('_', ' ')} of the browser did not stand still`); }
  return { cdp, paused };
}

export async function keep(order: KeeperOrder, say: (reply: KeeperReply) => void, asks: (listener: (ask: KeeperAsk | 'end') => void) => void): Promise<void> {
  if (!sameProcess(order.pid, order.started)) { say({ failed: 'the browser process is not the expected one' }); return; }
  const stopGuard = guardProcess(order.pid);
  let held: { cdp: CdpWire; paused?: PagePause };
  try { held = await hold(order); }
  catch (error) { await stopGuard(); throw error; }
  const { cdp, paused } = held;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  let ending = false;
  const letGo = () => { void stopGuard().then(finish); };
  /** `now`: its pages may run without their identity, so there is no time to ask nicely. */
  const closeBrowser = async (now = false) => {
    if (ending) return;
    ending = true;
    rmSync(order.record, { force: true });
    if (!now) {
      await (cdp.open ? Promise.resolve(cdp) : connectCdp(order.port, 1000)).then(wire => wire.send('Browser.close')).catch(() => undefined);
      await waitForExit(order.pid, CLOSE_MS);
    }
    if (sameProcess(order.pid, order.started)) await host.killProcessTree(order.pid).catch(() => undefined);
    letGo();
  };

  let deadline: NodeJS.Timeout | undefined;
  const wait = () => { deadline ??= setTimeout(() => void closeBrowser(), order.deadlineMs); };
  const server = net.createServer(socket => serve(socket));
  let owner: net.Socket | undefined;
  const serve = (socket: net.Socket) => {
    let buffer = '', released = false;
    const reply = (answer: ClaimReply) => socket.write(JSON.stringify(answer) + '\n');
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    // A page can make the browser talk to this port. What it sends begins with an HTTP request line and ends here.
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let ask: ClaimAsk;
        try { ask = JSON.parse(line) as ClaimAsk; } catch { socket.destroy(); return; }
        if (!sameToken(String(ask?.token ?? ''), order.token) || (owner && owner !== socket)) { reply({ ok: false, error: owner ? 'already claimed' : 'wrong token' }); socket.end(); return; }
        void obey(ask.do);
      }
      if (buffer.length > FIRST_LINE_LIMIT) socket.destroy();
    });
    const obey = async (what: ClaimAsk['do']) => {
      if (what === 'claim') {
        if (ending) { reply({ ok: false, error: 'the browser is closing' }); return; }
        owner = socket;
        clearTimeout(deadline);
        reply({ ok: true });
      } else if (owner !== socket) reply({ ok: false, error: 'claim first' });
      else if (what === 'yield') { await paused?.yield(); reply({ ok: true }); }
      else if (what === 'release') { released = true; await (paused ? paused.end() : cdp.close()); reply({ ok: true }); }
      else if (what === 'done') { ending = true; reply({ ok: true }); letGo(); }
      else if (what === 'close') { await closeBrowser(); reply({ ok: true }); }
    };
    socket.on('close', () => { if (owner === socket && !ending) void closeBrowser(released && Boolean(paused)); });
  };
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });

  // The browser may end by itself, or with the Waymark that is still its owner.
  const watch = setInterval(() => { if (!ending && !processRuns(order.pid)) { rmSync(order.record, { force: true }); ending = true; letGo(); } }, 500);
  asks(ask => {
    if (ask === 'end') { wait(); return; }
    if (ask.do === 'cancel') { ending = true; letGo(); return; }
    void paused?.present();
    wait();
  });
  // The one that leaves says so within moments. If it neither does nor ends, the wait begins all the same.
  const hung = setTimeout(wait, HUNG_MS);
  say({ ready: true, port: (server.address() as net.AddressInfo).port });
  await finished;
  clearTimeout(hung);
  clearInterval(watch);
  clearTimeout(deadline);
  server.close();
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Entry point: one order as the first line of stdin, then what the leaving Waymark asks; one reply on stdout. */
export async function main(): Promise<void> {
  // The Waymark that reads the reply leaves soon after it.
  process.stdout.on('error', () => undefined);
  const listeners: Array<(ask: KeeperAsk | 'end') => void> = [], early: Array<KeeperAsk | 'end'> = [];
  const tell = (ask: KeeperAsk | 'end') => { if (listeners.length) for (const listener of listeners) listener(ask); else early.push(ask); };
  const lines = createInterface({ input: process.stdin });
  const order = await new Promise<KeeperOrder | undefined>(resolve => {
    lines.once('line', first => { lines.on('line', line => tell(JSON.parse(line) as KeeperAsk)); resolve(JSON.parse(first) as KeeperOrder); });
    lines.once('close', () => { tell('end'); resolve(undefined); });
  });
  const say = (reply: KeeperReply) => { process.stdout.write(JSON.stringify(reply) + '\n'); };
  try { if (order) await keep(order, say, listener => { listeners.push(listener); for (const ask of early.splice(0)) listener(ask); }); }
  catch (error) { say({ failed: error instanceof Error ? error.message : String(error) }); }
  // Time for the last lines, to the watcher too, to leave this process.
  setTimeout(() => process.exit(0), 200);
}
