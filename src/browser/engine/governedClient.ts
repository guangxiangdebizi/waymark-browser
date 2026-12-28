import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { CdpDoor, CdpGovernance } from '../../core/cdpGovernance.js';
import { WaymarkError } from '../../errors.js';

/** A program's own connection to a browser that Waymark governs (#106): the door to the endpoint, and every message through it. */

/** The browser's path behind the secret, or undefined: a wrong secret, a web page, or an address of one tab that would go round the rules. */
export function behindDoor(door: CdpDoor, req: IncomingMessage): string | undefined {
  // Browsers name the page a socket comes from, programs do not.
  if (req.headers.origin !== undefined) return undefined;
  const [, given = '', ...rest] = (req.url ?? '').split('/'), a = Buffer.from(given), b = Buffer.from(door.secret), path = '/' + rest.join('/');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  return /^\/json\/version\/?$/.test(path) || path.startsWith('/devtools/browser/') ? path : undefined;
}

interface Wire { toBrowser(raw: string): void; toClient(message: object): void; ask(method: string, params: Record<string, unknown>, sessionId?: string): Promise<any> }

const SCRIPT = /^Runtime\.(evaluate|callFunctionOn)$/;
/** What a step on an element ends in. */
const RETRIED = /^(DOM|Input)\./;
/** Between two tries of a client that repeats a step by itself. */
const TRIED_AGAIN_MS = 700;

/** All a client hears of a tab that a person holds: which frames there are, or it would lose track of the tab. Not what the page shows, sends or gets. */
const STRUCTURE = /^((Target|Inspector)\.|Page\.(frame|lifecycleEvent|loadEventFired|domContentEventFired|navigatedWithinDocument)|Runtime\.executionContext)/;

export class GovernedClient {
  /** The tab a session belongs to: its own, or that of the page around a frame or worker. */
  private readonly tabs = new Map<string, { target: string; type: string }>();
  private readonly lanes = new Map<string, Promise<void>>();
  /** Requests for a new tab, by the number the client gave them, and when each is answered. */
  private readonly opening = new Map<number, () => void>();
  /** Pages that came up while such a request ran: the answer says whether they are this client's. */
  private readonly unnamed = new Map<string, Promise<unknown>>();
  private named: Promise<unknown> = Promise.resolve();
  private readonly unseen = new Set<string>();
  /** The last refusal in each tab of what a client repeats by itself, and whether the client has tried the same again since. */
  private readonly last = new Map<string, { why: string; at: number; again: boolean; error: unknown }>();

  constructor(private readonly rules: CdpGovernance, private readonly wire: Wire) {}

  fromClient(raw: string): void {
    let msg: { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
    try { msg = JSON.parse(raw); } catch { return; }
    if (typeof msg?.id !== 'number' || typeof msg.method !== 'string') return;
    const tab = msg.sessionId ? this.tabs.get(msg.sessionId) : undefined, lane = tab?.target ?? '', via = msg.sessionId ? { sessionId: msg.sessionId } : {};
    const work = async () => {
      try {
        await this.unnamed.get(lane);
        if (SCRIPT.test(msg.method)) this.tellAgain(lane);
        const answer = await this.rules.before({ method: msg.method, params: msg.params ?? {}, target: tab?.target, type: tab?.type ?? 'browser' });
        if (answer) { this.wire.toClient({ id: msg.id, result: answer.result, ...via }); return; }
        if (msg.method === 'Target.createTarget') this.named = Promise.all([this.named, new Promise<void>(done => this.opening.set(msg.id, done))]);
        this.wire.toBrowser(raw);
      } catch (error) {
        if (RETRIED.test(msg.method)) this.remember(lane, msg.method, error);
        this.wire.toClient({ id: msg.id, ...refusal(msg.method, error), ...via });
      }
    };
    // In the order they came: a key must not pass the click before it because that one was looked at for longer.
    const next = (this.lanes.get(lane) ?? Promise.resolve()).then(work);
    this.lanes.set(lane, next);
  }

  /**
   * Playwright takes a refusal for a page that is changing, tries the step again until its time is up and then names
   * only the time. A refusal in a script ends the step with its reason. So a client that shows this by trying the same
   * thing twice at once hears the reason once more, in place of the script its third try begins with.
   */
  private remember(lane: string, method: string, error: unknown): void {
    const why = `${method} ${String(error)}`, before = this.last.get(lane), at = Date.now();
    this.last.set(lane, { why, at, again: before?.why === why && at - before.at < TRIED_AGAIN_MS, error });
  }

  private tellAgain(lane: string): void {
    const last = this.last.get(lane);
    if (!last?.again || Date.now() - last.at > TRIED_AGAIN_MS) return;
    this.last.delete(lane);
    throw last.error;
  }

  /** Whether an event or answer of the browser is for the client. */
  passes(raw: string): boolean {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return false; }
    if (typeof msg.id === 'number') {
      const named = this.opening.get(msg.id);
      if (named) {
        this.opening.delete(msg.id);
        if (msg.result?.targetId) this.rules.opened(msg.result.targetId);
        named();
      }
      return true;
    }
    const { method, params, sessionId } = msg;
    if (method === 'Target.attachedToTarget') return this.attached(params, sessionId);
    if (method === 'Target.detachedFromTarget') { this.tabs.delete(params.sessionId); return !this.unseen.delete(params.sessionId); }
    if (sessionId && this.unseen.has(sessionId)) return false;
    if (/^Target\.target(Created|InfoChanged)$/.test(method)) return !this.rules.hidden(params.targetInfo.targetId);
    const tab = sessionId && this.tabs.get(sessionId);
    if (!tab || STRUCTURE.test(method) || !this.rules.private(tab.target)) return true;
    // A request the client stopped to look at would keep the person waiting.
    if (method === 'Fetch.requestPaused') void this.wire.ask('Fetch.continueRequest', { requestId: params.requestId }, sessionId).catch(() => undefined);
    if (method === 'Fetch.authRequired') void this.wire.ask('Fetch.continueWithAuth', { requestId: params.requestId, authChallengeResponse: { response: 'Default' } }, sessionId).catch(() => undefined);
    return false;
  }

  private attached({ sessionId, targetInfo, waitingForDebugger }: any, parent?: string): boolean {
    const outer = parent ? this.tabs.get(parent) : undefined;
    // Puppeteer finds a page inside Chrome's own target for its tab, which is no page and has another id.
    const around = outer?.type === 'tab' ? undefined : outer;
    if (this.unseen.has(parent ?? '') || !around && this.rules.hidden(targetInfo.targetId)) {
      this.unseen.add(sessionId);
      if (waitingForDebugger) void this.wire.ask('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => undefined);
      return false;
    }
    this.tabs.set(sessionId, { target: around?.target ?? targetInfo.targetId, type: targetInfo.type });
    if (!around && targetInfo.openerId) this.rules.opened(targetInfo.targetId, targetInfo.openerId);
    else if (!around && this.opening.size) this.unnamed.set(targetInfo.targetId, this.named.finally(() => this.unnamed.delete(targetInfo.targetId)));
    return true;
  }
}

function refusal(method: string, error: unknown): object {
  const plain = error instanceof Error ? error.message : String(error);
  // Clients show the message and drop the rest, so the code stands in it.
  const message = error instanceof WaymarkError ? `${error.code}: ${plain}` : plain;
  // Playwright takes any other error of a script for a page that is changing and tries until its time is up.
  if (SCRIPT.test(method)) {
    return { result: { result: { type: 'undefined' }, exceptionDetails: { exceptionId: 0, text: message, lineNumber: 0, columnNumber: 0, exception: { type: 'object', subtype: 'error', className: 'Error', description: message } } } };
  }
  return { error: { code: -32000, message, ...(error instanceof WaymarkError ? { data: { code: error.code, ...error.data } } : {}) } };
}
