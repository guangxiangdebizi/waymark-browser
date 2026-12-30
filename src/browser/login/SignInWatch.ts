import { randomUUID } from 'node:crypto';
import type { CDPSession, Page, Request, WebSocket } from 'playwright-core';
import type { LoginSecret } from '../../core/login/Vault.js';
import type { JarCookie } from '../AuthProbe.js';
import { evalInRefWorld } from '../perception/refWorld.js';
import { SESSION_NAME, SIGN_IN_STATE_SOURCE, type SignInState } from './form.js';
import { watchScript, type WatchMessage } from './watchScript.js';

/** What the site looked like before a sign-in: what it kept in the browser, and in which document. */
interface Before { cookies: Map<string, string>; storage: Record<string, string>; document?: string }
export interface Attempt extends LoginSecret { origin: string; before: Before; at: number }
export type SignInOutcome = 'signed_in' | 'refused' | 'needs_code' | 'not_sent' | 'unknown';

export interface WatchHost {
  /** Whether sign-ins of this page are kept: never in a profile that forgets everything. */
  wanted(page: Page): boolean;
  cookies(page: Page, origin: string): Promise<JarCookie[]>;
  /** A sign-in somebody typed went through. */
  worked(page: Page, attempt: Attempt): Promise<void>;
  /** Secrets that are on their way through a page. */
  heard(entry: LoginSecret): void;
}

const POLL_MS = 350;
/** How long an answer to a sign-in may take, and how long somebody may look for the code it asks for. */
const ANSWER_MS = 20_000, CODE_MS = 10 * 60_000;
/** A page has to look the same this many times: a form is often taken away and put back while the answer comes. */
const STEADY = 3;
/** An account typed on the first of two pages belongs to the password typed soon after. */
const ACCOUNT_MS = 5 * 60_000;
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); });
const cookieKey = (cookie: JarCookie) => `${cookie.name}\0${cookie.domain}\0${cookie.path}`;
const ofSession = (cookies: JarCookie[]) => new Map(cookies.filter(cookie => cookie.httpOnly || SESSION_NAME.test(cookie.name)).map(cookie => [cookieKey(cookie), cookie.value]));

/** What a page asks for to draw itself or to count its visitors. No sign-in goes that way, and neither does it with a script that has a plain address. */
const BESIDES = new Set(['image', 'stylesheet', 'font', 'media', 'texttrack', 'manifest', 'ping', 'cspviolationreport']);
const couldCarry = (request: Request) => !BESIDES.has(request.resourceType()) && (request.resourceType() !== 'script' || request.url().includes('?'));

/** Whether a page has sent anything since then that a sign-in could have been in. */
export interface Sending { readonly any: boolean; stop(): void }

export const readSignInState = (page: Page): Promise<SignInState | undefined> => evalInRefWorld<SignInState>(page, SIGN_IN_STATE_SOURCE, 2500).catch(() => undefined);

/**
 * Notices that somebody signs in, and whether it worked. A guest session of its own per tab gives one function to one
 * isolated world of each https document; it switches no DevTools domain on, so the page and the session that holds the
 * tab's identity notice nothing.
 */
export class SignInWatch {
  private readonly tabs = new WeakMap<Page, { session?: Promise<CDPSession | undefined>; name: string; account?: { origin: string; user: string; at: number }; before?: Promise<Before> & { origin?: string }; attempt?: Attempt; judging?: boolean; turn: number; sockets: Set<WebSocket> }>();

  constructor(private readonly host: WatchHost) {}

  attach(page: Page): void {
    if (this.tabs.has(page)) return;
    const sockets = new Set<WebSocket>();
    this.tabs.set(page, { name: `wm${randomUUID().replaceAll('-', '').slice(0, 12)}`, turn: 0, sockets });
    page.on('websocket', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) void this.install(page); });
    void this.install(page);
  }

  private async install(page: Page): Promise<void> {
    const tab = this.tabs.get(page)!, turn = ++tab.turn;
    if (!page.url().startsWith('https:') || page.isClosed() || !this.host.wanted(page)) return;
    tab.session ??= this.open(page, tab.name);
    for (let attempt = 0; attempt < 3 && tab.turn === turn && !page.isClosed(); attempt++) {
      const session = await tab.session;
      if (!session) return;
      try {
        const { frameTree } = await session.send('Page.getFrameTree');
        const { executionContextId } = await session.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'waymark-sign-in' });
        await session.send('Runtime.addBinding', { name: tab.name, executionContextId });
        await session.send('Runtime.evaluate', { contextId: executionContextId, expression: watchScript(tab.name), silent: true });
        return;
      } catch { await pause(80 * (attempt + 1)); } // The document was replaced in between.
    }
  }

  /** Undefined where the engine has no DevTools: there sign-ins are used and not noticed. */
  private async open(page: Page, name: string): Promise<CDPSession | undefined> {
    try {
      const session = await page.context().newCDPSession(page);
      session.on('Runtime.bindingCalled', event => { if (event.name === name) void this.hear(page, event.payload).catch(() => undefined); });
      return session;
    } catch { return undefined; }
  }

  private async hear(page: Page, payload: string): Promise<void> {
    const tab = this.tabs.get(page)!, message = JSON.parse(payload) as WatchMessage;
    if (!this.host.wanted(page) || !message.origin.startsWith('https:')) return;
    if (message.type === 'account') { tab.account = { origin: message.origin, user: message.user ?? '', at: Date.now() }; return; }
    if (message.type === 'begin') { tab.before = Object.assign(this.look(page, message.origin, message), { origin: message.origin }); return; }
    if (message.type !== 'attempt') return;
    const kept = tab.account?.origin === message.origin && Date.now() - tab.account.at < ACCOUNT_MS ? tab.account.user : '';
    const entry = { user: message.user ?? kept, secret: message.secret };
    this.host.heard(entry);
    const before = tab.before?.origin === message.origin ? await tab.before : await this.look(page, message.origin, message);
    tab.attempt = { ...entry, origin: message.origin, before, at: Date.now() };
    if (tab.judging) return;
    tab.judging = true;
    try { await this.follow(page, tab); } finally { tab.judging = false; }
  }

  /** The latest attempt of a tab, until it worked or nothing came of it. A person who mistyped tries again in between. */
  private async follow(page: Page, tab: { attempt?: Attempt }): Promise<void> {
    while (tab.attempt) {
      const attempt = tab.attempt, outcome = await this.outcome(page, attempt, () => tab.attempt !== attempt);
      if (tab.attempt !== attempt) continue;
      tab.attempt = undefined;
      if (outcome === 'signed_in') await this.host.worked(page, attempt);
    }
  }

  /** Listens from now on. A socket that is open already can carry a sign-in as well. */
  sending(page: Page): Sending {
    let any = false;
    const sockets = [...this.tabs.get(page)?.sockets ?? []], sent = () => { any = true; }, asked = (request: Request) => { any ||= couldCarry(request); };
    page.on('request', asked);
    page.on('websocket', sent);
    for (const socket of sockets) socket.on('framesent', sent);
    return { get any() { return any; }, stop() { page.off('request', asked); page.off('websocket', sent); for (const socket of sockets) socket.off('framesent', sent); } };
  }

  async look(page: Page, origin: string, seen?: { storage: Record<string, string>; document: string }): Promise<Before> {
    const [cookies, state] = await Promise.all([this.host.cookies(page, origin).catch(() => []), seen ?? readSignInState(page)]);
    return { cookies: ofSession(cookies), storage: state?.storage ?? {}, document: state?.document };
  }

  /** Whether the site keeps something new for this browser, as it does for somebody it let in. */
  private async keepsMore(page: Page, attempt: Attempt, state?: SignInState): Promise<boolean> {
    const { cookies, storage } = attempt.before;
    if (state && state.origin === attempt.origin && Object.entries(state.storage).some(([key, print]) => storage[key] !== print)) return true;
    return [...ofSession(await this.host.cookies(page, attempt.origin).catch(() => []))].some(([key, value]) => value && cookies.get(key) !== value);
  }

  /**
   * What came of an attempt. signed_in: the form is gone for good, nothing says no, and the site keeps something new.
   * refused: the form is there again, in a new document, emptied, or with words of refusal. needs_code goes on until
   * the code was given, for a caller that waits so long (`patient`).
   */
  async outcome(page: Page, attempt: Attempt, stop: () => boolean = () => false, patient = true): Promise<SignInOutcome> {
    let gone = 0, refused = 0, code = 0, end = Date.now() + ANSWER_MS;
    while (Date.now() < end && !stop()) {
      await pause(POLL_MS);
      if (page.isClosed()) return await this.keepsMore(page, attempt) ? 'signed_in' : 'unknown';
      const state = await readSignInState(page);
      if (!state) continue;
      if (state.asksCode && !state.filled) {
        if (++code < STEADY) continue;
        if (!patient) return 'needs_code';
        end = Math.max(end, attempt.at + CODE_MS);
        gone = refused = 0;
        await pause(1000);
        continue;
      }
      if (state.asksPassword) {
        gone = 0;
        const back = state.document !== attempt.before.document && attempt.before.document !== undefined || state.refuses;
        // Some pages empty the field while they still wait for the answer.
        refused = back ? refused + 1 : state.filled ? 0 : refused + 0.25;
        if (refused >= STEADY) return 'refused';
        continue;
      }
      refused = 0;
      if (state.refuses && ++gone >= STEADY * 2) return 'refused';
      if (!state.refuses && ++gone >= STEADY && await this.keepsMore(page, attempt, state)) return 'signed_in';
    }
    return 'unknown';
  }
}
