import { setTimeout as sleep } from 'node:timers/promises';
import type { DevicePersona } from '../../persona/PersonaCatalog.js';
import { applyPersonaCdpOverrides, buildEngineInitScript, personaCdpOverrides } from '../../persona/PersonaInjector.js';
import type { CdpWire } from './cdpWire.js';

/** Targets that run a site's code. The others are the browser's own surfaces. */
const RUNS_CODE = new Set(['page', 'iframe', 'worker', 'shared_worker', 'service_worker', 'background_page', 'webview']);
const POLL_MS = 10;
/** The state has to hold this many looks in a row: a page that just navigated shows its new frames and workers a moment later. */
const STEADY = 3;
/**
 * A worker that has not answered by then is not running: a running one answers between two statements. It belongs to a
 * page in the back/forward cache, or it waits for its page to load it. Our `pause` lies before its next statement.
 */
const WORKER_ANSWERS_MS = 400;
/** A page that is told to stop while its document changes may have done so in the old one. It is told again. */
const TELL_AGAIN_MS = 250;

interface Halted { type: string; id: string; url: string; /** New, and not started yet: Chrome holds it for us. */ held: boolean; /** The next statement it runs stops it. */ armed: boolean; stopped: boolean; /** When it was last told to stop. */ asked: number; error?: string }

export interface PagePause {
  /** Waits until no page and no worker can run another statement; returns what still can. */
  settled(timeoutMs?: number): Promise<string[]>;
  /** The whole persona from this client, once the one that applied it has left: for a page that comes back out of the back/forward cache. */
  present(): Promise<void>;
  /** Takes back what `present` set, while everything still stands: time zone and locale take one client only. */
  yield(): Promise<void>;
  /** Ends the pause, and with it the connection. */
  end(): Promise<void>;
}

function tellAgain(cdp: CdpWire, targets: ReadonlyMap<string, Halted>, stop: (sessionId: string, target: Halted) => Promise<void>): () => void {
  const timer = setInterval(() => {
    if (!cdp.open) { clearInterval(timer); return; }
    for (const [sessionId, target] of targets) if (!target.held && !target.stopped && !target.type.includes('worker') && Date.now() - target.asked > TELL_AGAIN_MS) void stop(sessionId, target).catch(() => undefined);
  }, TELL_AGAIN_MS);
  timer.unref();
  return () => clearInterval(timer);
}

const takeZoneBack = (cdp: CdpWire, sessionId: string): Promise<unknown> => Promise.all([
  cdp.send('Emulation.setTimezoneOverride', { timezoneId: '' }, sessionId).catch(() => undefined),
  cdp.send('Emulation.setLocaleOverride', {}, sessionId).catch(() => undefined)
]);

/**
 * Stops every page and worker of a browser, new documents included, for as long as `cdp` is connected (#142).
 *
 * A persona lives in the DevTools session that applied it. When that client leaves, Chrome puts the machine's own time
 * zone, locale, platform and screen back at once, also those another client set to the same values (measured on 145 and
 * 158). So the change of client happens while nothing runs: `Debugger.pause` halts what is there, `debugger` as the
 * first statement halts a document that a navigation already under way brings, and new targets wait for us to start
 * them. Behind that `debugger` lies the persona's own script, for a document that no other client saw arrive. A pause ends only when the last client in the debugger has gone, so the next one can join before this one leaves.
 *
 * One kind of page has no first statement to stop at: one that a person fetches with Back out of the back/forward cache,
 * as it was when it was left. So this client also presents the persona itself while it is alone, and stops such a page
 * when it hears of it.
 */
export async function pauseBrowser(cdp: CdpWire, persona?: DevicePersona): Promise<PagePause> {
  const targets = new Map<string, Halted>();
  const attachToNew = (sessionId?: string) => cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
  // Chrome takes the User-Agent from every client, and what a request carries falls back when one of them leaves.
  const agent = persona && { ...personaCdpOverrides(persona).userAgentOverride };
  let alone = false;
  const present = (sessionId: string, { type }: Halted): Promise<unknown> => alone && persona
    ? applyPersonaCdpOverrides((method, params) => cdp.send(method, params, sessionId), persona, type.includes('worker') ? 'worker' : type === 'page' ? 'page' : 'iframe')
    : agent ? cdp.send('Emulation.setUserAgentOverride', agent, sessionId).catch(() => undefined) : Promise.resolve();
  const stop = async (sessionId: string, target: Halted) => {
    target.asked = Date.now();
    await cdp.send('Debugger.pause', {}, sessionId);
    target.armed = true;
    // A statement of our own, so an idle page stops now and draws nothing either. It answers when the pause ends. A worker
    // draws nothing, and one that another client has stopped would go on after it.
    if (!target.type.includes('worker')) void cdp.send('Runtime.evaluate', { expression: '0', silent: true }, sessionId, 10 * 60_000).catch(() => undefined);
  };
  const halt = async (sessionId: string, target: Halted) => {
    const page = !target.type.includes('worker');
    // Sent together and in this order, so nothing the target does fits between them.
    await Promise.all([
      attachToNew(sessionId).catch(() => undefined),
      cdp.send('Debugger.enable', {}, sessionId),
      present(sessionId, target),
      ...(page ? [cdp.send('Page.enable', {}, sessionId), cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `debugger;\n${persona ? buildEngineInitScript(persona, target.type === 'page' ? 'page' : 'iframe') : ''}` }, sessionId)] : [])
    ]);
    // A frame held at its start would begin, unseen by the next client, when this one leaves. So it begins now, up to that first statement.
    if (target.held && target.type === 'iframe') { target.held = false; await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId); return; }
    if (!target.held && !target.stopped) await stop(sessionId, target);
  };
  cdp.on(({ method, params, sessionId }) => {
    if (method === 'Target.attachedToTarget') {
      const { type, url, targetId: id } = params.targetInfo as { type: string; url: string; targetId: string };
      if (!RUNS_CODE.has(type)) { void attachToNew(params.sessionId).catch(() => undefined); return; }
      const target: Halted = { type, id, url, held: Boolean(params.waitingForDebugger), armed: false, stopped: false, asked: Date.now() };
      targets.set(params.sessionId, target);
      void halt(params.sessionId, target).catch(error => { target.error = error instanceof Error ? error.message : String(error); });
    } else if (method === 'Target.detachedFromTarget') targets.delete(params.sessionId);
    else if (method === 'Debugger.paused' && sessionId && targets.has(sessionId)) targets.get(sessionId)!.stopped = true;
    // A target has the id of its topmost frame. The new document reports its own stop after this.
    else if (method === 'Page.frameNavigated' && sessionId && targets.get(sessionId)?.id === params.frame.id) targets.get(sessionId)!.stopped = false;
    else if (method === 'Debugger.resumed' && sessionId && targets.has(sessionId)) {
      // The other client starts a worker that is new to it, and with that ends our pause.
      const target = Object.assign(targets.get(sessionId)!, { stopped: false, armed: false });
      void stop(sessionId, target).catch(error => { target.error = error instanceof Error ? error.message : String(error); });
    }
  });
  // Out of the cache: the page runs again. Chrome does not always carry the time zone over to it, and says nothing of its workers and frames.
  const cameBack = async (sessionId: string, target: Halted) => {
    const sent = [takeZoneBack(cdp, sessionId), present(sessionId, target), cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, sessionId)];
    await Promise.all([...sent, attachToNew(sessionId)]);
    await stop(sessionId, target);
  };
  cdp.on(({ method, params, sessionId }) => {
    const target = method === 'Page.frameNavigated' && params.type === 'BackForwardCacheRestore' && sessionId && targets.get(sessionId);
    if (target && alone) void cameBack(sessionId!, target).catch(() => undefined);
  });
  await attachToNew();
  const running = () => [...targets.values()].filter(({ type, held, armed, stopped, asked }) => !held && !stopped && !(type.includes('worker') && armed) && !(type === 'worker' && Date.now() - asked > WORKER_ANSWERS_MS));
  const enough = tellAgain(cdp, targets, stop);
  return {
    async settled(timeoutMs = 15_000) {
      const until = Date.now() + timeoutMs;
      for (let steady = 0; steady < STEADY; steady = running().length ? 0 : steady + 1) {
        if (Date.now() > until || !cdp.open) return cdp.open ? running().map(({ type }) => type) : ['browser'];
        await sleep(POLL_MS);
      }
      return [];
    },
    present: async () => { alone = true; await Promise.all([...targets].map(([sessionId, target]) => present(sessionId, target))); },
    yield: async () => {
      if (!alone) return;
      alone = false;
      await Promise.all([...targets].filter(([, { type }]) => !type.includes('worker')).map(([sessionId]) => takeZoneBack(cdp, sessionId)));
    },
    end: () => { enough(); return cdp.close(); }
  };
}
