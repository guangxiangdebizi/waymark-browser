import { setTimeout as delay } from 'node:timers/promises';
import type { NetLog } from '../../audit/netlog/netlog.js';
import type { KeepRule } from '../../audit/netlog/keepRules.js';
import { isSignInOrPayment, redactAddress, redactBody, redactHeaders, scrub, type Scope } from '../../audit/netlog/redact.js';
import type { Body, NewRow, Origin, ShownDevice } from '../../audit/netlog/rows.js';
import type { UpCall } from '../engine/stealthWorlds.js';
import type { NetworkTap, TapConnection, TappedTarget } from '../engine/networkTap.js';
import { header, isNetwork, isStatic, postData, startExchange, takeResponse, type Exchange } from './exchange.js';
import { LeavingWatch } from './leaving.js';
import { ReadsWatch } from './reads.js';

/** The browser whose traffic is recorded. */
export interface NetSource {
  /** The profile of a tab. The desktop app has tabs of several in one browser. */
  profile: string | ((target: string) => Promise<string | undefined>);
  engine: string;
  device?: (profile: string) => ShownDevice | undefined;
  /** Waymark's own pages, which are not recorded. */
  isOwnPage?: (url: string) => boolean;
  redactUrls?: boolean;
}

/**
 * `visits`: by the loader of the document, which every request names. A new one counts from its arrival; until then the old
 * page is still there. `going`: it is about to be left. `unowned`: the rows of a new tab until somebody can say whose it is.
 */
interface Tab { target: string; profile: string; unowned?: NewRow[]; current: Visit; visits: Map<string, Visit>; left?: { visit?: string; at: number }; going?: boolean; known: Promise<void> }
interface Visit { id?: string; kept: number; answers: number; notKept: number; writing: Set<Promise<void>> }
/** A row without the tab it is of. */
type Unplaced = NewRow extends infer Row ? Row extends NewRow ? Omit<Row, 'profile' | 'target' | 'tab' | 'task' | 'visit'> : never : never;
const newVisit = (id?: string): Visit => ({ id, kept: 0, answers: 0, notKept: 0, writing: new Set() });
interface Session { origin: Origin; target: string; tab: Tab }

const ORIGINS = new Set<string>(['page', 'iframe', 'worker', 'shared_worker', 'service_worker']);
/** The last headers of an answer come a moment after its end. */
const LATE_HEADERS_MS = 60;
const BODY_TIMEOUT_MS = 10_000;
/** An answer is not fetched from the browser when it is this much larger than what is kept of it. */
const CUT_FROM = 8;
const FRAMES_KEPT = 200;
const EARLY_MAX = 200;
/** How long leaving a page may wait for the last of its reads. */
const LAST_ASK_MS = 300;
/** Whoever opened a tab is known by then, also of one that a click opened. After that it is nobody's, such as the person's own. */
const OWNER_COMES_MS = 60_000;
/** A request the old document sent on its way out is announced after the new one has arrived. */
const JUST_LEFT_MS = 1000;
/** An answer's end follows its head at once, or it may never be told: then the row is written without it. */
const END_FOLLOWS_MS = 500;
/** What Chrome still says about the requests of a document that was left comes within this time. */
const LEFT_OPEN_MS = 300;
/** Requests whose row is written and whose end would still be added to it. A page can go on asking for days. */
const NOTED_MAX = 1000;

export class RecorderTap implements NetworkTap {
  constructor(private readonly log: NetLog, private readonly source: NetSource) {}
  connect(call: UpCall): TapConnection { return new Recorder(this.log, this.source, call); }
}

/**
 * Turns DevTools' Network events of one browser into rows of the network record (#196). It only listens: the one thing
 * it asks of the browser for each exchange is the body of a refused or a wanted answer.
 */
class Recorder implements TapConnection {
  private readonly sessions = new Map<string, Session>();
  private readonly tabs = new Map<string, Tab>();
  private readonly open = new Map<string, Exchange>();
  /** A row is often written after its tab has closed. */
  private readonly owner = new WeakMap<Exchange, { tab: Tab; visit: Visit }>();
  /** Headers that came before the request they belong to. */
  private readonly early = new Map<string, { sent?: any; received?: any }>();
  /** Those of `open` that have their row already, oldest first. */
  private readonly noted = new Set<Exchange>();
  private readonly leaving: LeavingWatch;
  private readonly reads: ReadsWatch;

  private readonly ownerKnown = (target: string): void => { const tab = this.tabs.get(target); if (tab) this.owned(tab); };

  constructor(private readonly log: NetLog, private readonly source: NetSource, private readonly call: UpCall) {
    log.ownerKnown.add(this.ownerKnown);
    this.leaving = new LeavingWatch(call, (sid, params) => this.leftBehind(sid, params));
    this.reads = new ReadsWatch(call, (sid, reads) => {
      const session = this.sessions.get(sid);
      if (session) this.write(session.tab, session.tab.current.id, { k: 'r', at: Date.now(), reads });
    });
  }

  attached(sid: string, target: TappedTarget): void {
    // The browser's own extensions have workers too; they are no site.
    if (!ORIGINS.has(target.type) || target.type.endsWith('worker') && !/^(?:https?|blob|data):/.test(target.url)) return;
    const origin = target.type as Origin, parent = target.parent ? this.sessions.get(target.parent) : undefined;
    // A shared or a service worker belongs to no tab and is counted by itself.
    const tab = origin === 'page' ? this.tabFor(target.targetId) : parent?.tab ?? this.tabFor(target.targetId);
    const session: Session = { origin, target: target.targetId, tab };
    this.sessions.set(sid, session);
    // Playwright does this for tabs, frames and workers of a page; shared and service workers may be left out.
    void this.call('Network.enable', {}, sid).catch(() => undefined);
    const wanted = () => this.log.isAnonymous(tab.profile) && this.log.rules.readsOf(tab.profile);
    if (typeof this.source.profile === 'string') { if (wanted()) this.reads.install(sid, origin); }
    else void tab.known.then(() => { if (wanted() && this.sessions.has(sid)) this.reads.install(sid, origin); });
  }

  private tabFor(target: string): Tab {
    let tab = this.tabs.get(target);
    if (!tab) {
      const { profile } = this.source;
      const made: Tab = tab = { target, profile: typeof profile === 'string' ? profile : 'unknown', unowned: [], visits: new Map(), current: newVisit(), known: Promise.resolve() };
      if (typeof profile !== 'string') made.known = profile(target).then(name => { if (name) made.profile = name; }, () => undefined);
      this.tabs.set(target, tab);
      setTimeout(() => { made.unowned = undefined; }, OWNER_COMES_MS).unref();
    }
    return tab;
  }

  detached(sid: string): void {
    const session = this.sessions.get(sid);
    this.leaving.forget(sid);
    this.reads.forget(sid);
    this.sessions.delete(sid);
    // The tab or frame is gone and no more is said about what it still waited for.
    for (const exchange of [...this.open.values()]) if (exchange.sid === sid) this.giveUp(exchange);
    if (!session || session.target !== session.tab.target) return;
    this.visitOver(session.tab);
    this.tabs.delete(session.target);
  }

  closed(): void {
    for (const exchange of [...this.open.values()]) this.giveUp(exchange);
    for (const sid of this.sessions.keys()) this.reads.forget(sid);
    this.sessions.clear();
    for (const tab of this.tabs.values()) this.visitOver(tab);
    this.tabs.clear();
    this.log.ownerKnown.delete(this.ownerKnown);
    void this.log.store.flush();
  }

  private giveUp(exchange: Exchange): void {
    if (this.open.get(exchange.requestId) !== exchange) return;
    if (exchange.rowId) this.endSocket(exchange);
    else this.finish(exchange, true);
  }

  before(sid: string | undefined, method: string, params: any): Promise<void> | undefined {
    const at = method === 'Target.closeTarget' ? [...this.sessions].find(([, item]) => item.origin === 'page' && item.target === params?.targetId)?.[0] : sid;
    const session = at === undefined ? undefined : this.sessions.get(at);
    if (at === undefined || session?.origin !== 'page') return undefined;
    // Whoever turned the reads on or off meant the documents that come next.
    if (this.log.isAnonymous(session.tab.profile) && this.log.rules.readsOf(session.tab.profile)) this.reads.install(at, 'page');
    else this.reads.remove(at);
    if (!session.tab.current.id) return undefined;
    session.tab.going = true;
    const closes = method === 'Page.close' || method === 'Target.closeTarget';
    if (this.reads.has(at)) { if (!closes) this.leaving.navigating(at); return Promise.all([this.reads.ask(at, LAST_ASK_MS), closes ? this.leaving.closing(at, session.target) : undefined]).then(() => undefined); }
    return closes ? this.leaving.closing(at, session.target) : undefined;
  }

  event(sid: string, method: string, params: any): boolean {
    const session = this.sessions.get(sid);
    if (!session) return false;
    switch (method) {
      case 'Fetch.requestPaused': {
        const { tab } = session, old = tab.left && !tab.going && Date.now() - tab.left.at < JUST_LEFT_MS ? tab.left.visit : tab.current.id;
        return this.leaving.paused(sid, { ...params, from: session.origin, tab, visit: old });
      }
      case 'Page.frameStartedNavigating': if (session.origin === 'page' && params.frameId === session.target && session.tab.current.id && this.reads.has(sid) && params.navigationType !== 'sameDocument') void this.leaving.navigating(sid); break;
      case 'Page.frameDetached': this.leftOpen(sid, item => item.frameId === params.frameId); break;
      case 'Page.frameNavigated': this.documentLeft(sid, session, params.frame); if (session.origin === 'page' && !params.frame?.parentId) this.arrived(sid, session.tab, params.frame?.loaderId); if (params.frame?.id === session.target) this.reads.arrived(sid); break;
      case 'Network.requestWillBeSent': this.requested(sid, session, params); break;
      case 'Network.requestWillBeSentExtraInfo': this.sentHeaders(params); break;
      case 'Network.responseReceived': this.answered(params); break;
      case 'Network.responseReceivedExtraInfo': this.receivedHeaders(params); break;
      case 'Network.loadingFinished': this.ended(sid, params); break;
      case 'Network.loadingFailed': this.ended(sid, params, params.canceled ? 'canceled' : String(params.blockedReason ?? params.errorText ?? 'failed')); break;
      case 'Network.webSocketCreated': this.socket(sid, session, params); break;
      default: if (method.startsWith('Network.webSocket')) this.socketEvent(method, params);
    }
    return false;
  }

  private answered(params: any): void {
    const exchange = this.open.get(params.requestId);
    if (!exchange || !params.response) return;
    takeResponse(exchange, params.response, params.type);
    exchange.wantsMore = Boolean(params.hasExtraInfo);
    exchange.ms = Math.max(0, Math.round((params.timestamp - exchange.clock) * 1000));
    setTimeout(() => this.noteOpen(exchange), END_FOLLOWS_MS).unref();
  }

  private documentLeft(sid: string, session: Session, frame: any): void {
    const whole = !frame?.parentId || frame.id === session.target;
    // The next address of the tab may be on its way already. It is no request of the document that was left.
    this.leftOpen(sid, item => item.loader !== frame?.loaderId && (whole ? !(item.isDocument && item.frameId === session.target) : item.frameId === frame.id));
  }

  /** Chrome says no more about what a document still waited for when it was left (#285). */
  private leftOpen(sid: string, of: (exchange: Exchange) => boolean): void {
    const left = [...this.open.values()].filter(item => item.sid === sid && of(item));
    if (left.length) setTimeout(() => { for (const item of left) if (item.sentFrames) this.giveUp(item); else this.noteOpen(item); }, LEFT_OPEN_MS).unref();
  }

  private requested(sid: string, session: Session, params: any): void {
    const before = this.open.get(params.requestId);
    if (before && params.redirectResponse) {
      takeResponse(before, params.redirectResponse);
      before.ms = Math.round((params.timestamp - before.clock) * 1000);
      this.finish(before);
    }
    if (!isNetwork(params.request?.url) || this.source.isOwnPage?.(String(params.documentURL ?? params.request.url))) return;
    const { tab } = session;
    if (session.origin === 'page' && params.type === 'Document' && params.frameId === session.target && !params.redirectResponse) this.visit(tab, params.loaderId, params.request.url, params.request.urlFragment);
    const visit = tab.visits.get(params.loaderId) ?? tab.current;
    const exchange = startExchange(sid, session.origin, params, { target: tab.target, visit: visit.id });
    if (params.frameId && params.frameId !== session.target || session.origin !== 'page') exchange.frame = String(params.documentURL ?? '');
    this.track(exchange, tab, visit);
    this.leaving.seen(exchange.requestId);
    const early = this.early.get(exchange.requestId);
    if (!early) return;
    this.early.delete(exchange.requestId);
    if (early.sent) exchange.headers = early.sent.headers;
    if (early.received) this.receivedHeaders(early.received);
  }

  /**
   * The row of a request whose end has not been told, with what is known of it. Chrome tells no end for an answer that the page
   * does not read and that may not be stored (`no-store`), nor for what a document leaves behind (#285, measured on Chrome 159).
   * An end that comes later replaces this row.
   */
  private noteOpen(exchange: Exchange): void {
    if (this.open.get(exchange.requestId) !== exchange || exchange.noted || exchange.sentFrames) return;
    exchange.noted = { id: this.log.store.newId(), written: Promise.resolve() };
    exchange.noted.written = this.record(exchange, true);
    this.noted.add(exchange);
    if (this.noted.size > NOTED_MAX) { const [oldest] = this.noted; this.noted.delete(oldest); this.open.delete(oldest.requestId); }
  }

  private track(exchange: Exchange, tab: Tab, visit = tab.current): void { this.open.set(exchange.requestId, exchange); this.owner.set(exchange, { tab, visit }); }

  private visit(tab: Tab, loader: string, url: string, fragment?: string): void {
    const id = this.log.store.newId();
    tab.going = true;
    tab.visits.set(loader, newVisit(id));
    if (tab.visits.size > 20) tab.visits.delete(tab.visits.keys().next().value!);
    void tab.known.then(() => {
      const device = this.source.device?.(tab.profile);
      this.write(tab, id, { k: 'v', id, at: Date.now(), url: this.address(url, { document: true, fragment }), engine: this.source.engine, ...(device ? { device } : {}) });
    });
  }

  private arrived(sid: string, tab: Tab, loader: string): void {
    this.leaving.arrived(sid);
    this.reads.flush(sid);
    tab.left = { visit: tab.current.id, at: Date.now() };
    tab.going = false;
    const next = tab.visits.get(loader) ?? newVisit();
    if (next === tab.current) return;
    this.visitOver(tab);
    tab.current = next;
  }

  /** A completed request can still be waiting for its body when the page changes or closes. */
  private visitOver(tab: Tab): void {
    const visit = tab.current, page = this.log.tabOf(tab.target)?.tab;
    const report = () => {
      if (visit.answers || visit.notKept) this.log.onKept?.({ profile: tab.profile, tab: page, visit: visit.id, answers: visit.answers, bytes: visit.kept, notKept: visit.notKept });
    };
    if (visit.writing.size) void Promise.allSettled(visit.writing).then(report);
    else report();
  }

  private place(tab: Tab, visit?: string): { profile: string; target?: string; tab?: number; task?: string; visit?: string } {
    return { profile: tab.profile, target: tab.target, ...this.log.tabOf(tab.target), ...(visit ? { visit } : {}) };
  }

  private write(tab: Tab, visit: string | undefined, row: Unplaced): string {
    const place = this.place(tab, visit);
    if (place.task) this.owned(tab);
    const id = this.log.store.append({ ...row, ...place } as NewRow);
    if (!place.task) tab.unowned?.push({ ...row, id, ...place } as NewRow);
    return id;
  }

  /** What was recorded of a tab until its first owner was known is that one's too: the rows are written again, each in place of itself. */
  private owned(tab: Tab): void {
    const rows = tab.unowned, place = this.log.tabOf(tab.target);
    if (!rows || !place?.task) return;
    tab.unowned = undefined;
    for (const row of rows) this.log.store.append({ ...row, ...place });
  }

  private address(url: string, options: { document?: boolean; fragment?: string } = {}): string {
    return redactAddress(url, { ...options, names: this.source.redactUrls !== false }).slice(0, 4096);
  }

  private noteEarly(requestId: string, more: { sent?: any; received?: any }): void {
    this.early.set(requestId, { ...this.early.get(requestId), ...more });
    if (this.early.size > EARLY_MAX) this.early.delete(this.early.keys().next().value!);
  }

  private sentHeaders(params: any): void {
    const exchange = this.open.get(params.requestId);
    if (exchange) exchange.headers = params.headers; else this.noteEarly(params.requestId, { sent: params });
  }

  private receivedHeaders(params: any): void {
    const exchange = this.open.get(params.requestId);
    if (!exchange) { this.noteEarly(params.requestId, { received: params }); return; }
    exchange.received = params.headers;
    exchange.gotMore = true;
  }

  private ended(sid: string, params: any, error?: string): void {
    const exchange = this.open.get(params.requestId);
    if (!exchange || exchange.rowId) return;
    exchange.sid = sid;
    exchange.ms = Math.max(0, Math.round((params.timestamp - exchange.clock) * 1000));
    if (error) exchange.error = error;
    else exchange.bytes = Math.max(0, Math.round(params.encodedDataLength ?? 0));
    this.finish(exchange, false, exchange.wantsMore && !exchange.gotMore);
  }

  /** Register the write before even the wait for late headers, without blocking the tab. */
  private finish(exchange: Exchange, open = false, waitForHeaders = false): void {
    const { visit } = this.owner.get(exchange)!;
    const writing = this.finishRow(exchange, open, waitForHeaders);
    visit.writing.add(writing);
    void writing.finally(() => visit.writing.delete(writing));
  }

  /** A request ends here, once. `open`: no end was told, and nothing more will be. */
  private async finishRow(exchange: Exchange, open: boolean, waitForHeaders: boolean): Promise<void> {
    if (waitForHeaders) await delay(LATE_HEADERS_MS, undefined, { ref: false });
    if (this.open.get(exchange.requestId) !== exchange) return;
    this.open.delete(exchange.requestId);
    this.noted.delete(exchange);
    if (exchange.noted && open) return;
    await exchange.noted?.written;
    await this.record(exchange, open);
  }

  private async record(exchange: Exchange, open: boolean): Promise<void> {
    const { tab, visit } = this.owner.get(exchange)!;
    try {
      await tab.known;
      const detailed = !isStatic(exchange.type) || (exchange.status ?? 0) >= 400;
      const url = this.address(exchange.url, { document: exchange.isDocument, fragment: exchange.fragment });
      // Headers first: the cookies and tokens in them are then known when the bodies are read.
      const sent = detailed ? redactHeaders(exchange.headers) : undefined, received = detailed ? redactHeaders(exchange.received) : undefined;
      const [body, answer] = await Promise.all([exchange.sentAs ??= this.sentBody(exchange), exchange.error ? undefined : open ? this.answerSoFar(exchange) : this.answer(exchange, visit, tab.profile)]);
      this.write(tab, exchange.visit, {
        k: 'x', ...(exchange.noted ? { id: exchange.noted.id } : {}), at: exchange.startedAt, from: exchange.from, type: exchange.type, method: exchange.method, url,
        ...(exchange.frame ? { frame: this.address(exchange.frame, { document: true }).slice(0, 500) } : {}), ...(exchange.by ? { by: scrub(exchange.by) } : {}),
        ...(sent && Object.keys(sent).length ? { sent } : {}), ...(body ? { body } : {}), ...(exchange.status !== undefined ? { status: exchange.status } : {}),
        ...(exchange.mime ? { mime: exchange.mime } : {}), ...(exchange.protocol ? { protocol: exchange.protocol } : {}), ...(exchange.ip ? { ip: exchange.ip } : {}),
        ...(received && Object.keys(received).length ? { received } : {}), ...(answer?.body ? { answer: answer.body } : {}), ...(answer?.rule ? { keep: answer.rule.id } : {}),
        ...(exchange.bytes !== undefined ? { bytes: exchange.bytes } : {}), ...(exchange.ms !== undefined ? { ms: exchange.ms } : {}), ...(exchange.error ? { error: exchange.error } : {}),
        ...(exchange.cached ? { cached: exchange.cached } : {}), ...(open ? { open: true } : {}), ...(exchange.leaving ? { leaving: true } : {})
      });
    } catch { /* a record that cannot be made never reaches the page or the caller */ }
  }

  private async sentBody(exchange: Exchange): Promise<Body | undefined> {
    if (!exchange.hasBody) return undefined;
    const content = exchange.body ?? await this.call('Network.getRequestPostData', { requestId: exchange.requestId }, exchange.sid).then(({ postData: text, base64Encoded }) => Buffer.from(String(text), base64Encoded ? 'base64' : 'utf8'), () => undefined);
    if (!content) return { size: 0, dropped: 'gone' };
    return await this.store(content, { type: header(exchange.headers, 'content-type'), encoding: header(exchange.headers, 'content-encoding') });
  }

  private async store(content: Buffer, about: { type?: string; encoding?: string; scope?: Scope; max?: number }): Promise<Body> {
    const max = about.max ?? this.log.settings.maxBodyKb * 1024;
    // Masked whole and cut after, or half a secret could stay at the end.
    if (content.length > max * CUT_FROM) return { size: content.length, dropped: 'too_large' };
    const clean = redactBody(content, about, about.scope), cut = clean.body.length > max;
    return await this.log.store.body(cut ? clean.body.subarray(0, max) : clean.body, { text: clean.text, size: content.length, ...(cut ? { cut } : {}), ...(clean.unpacked ? { unpacked: true } : {}) });
  }

  /** The answer of a request that was refused, always; of another one, when a rule asks for it (#140). */
  private async answer(exchange: Exchange, visit: Visit, profile: string): Promise<{ body: Body; rule?: KeepRule } | undefined> {
    const { status = 0, bytes = 0 } = exchange, refused = status >= 400;
    const rule = refused || status < 200 || status >= 300 || !this.log.mayKeep(profile) ? undefined : this.log.rules.match({ profile, target: exchange.target, url: exchange.url, mime: exchange.mime });
    if (!refused && !rule) return undefined;
    const without = (dropped: 'too_large' | 'over_limit' | 'sign_in_address' | 'gone', size = bytes) => { if (rule) visit.notKept++; return { body: { size, dropped }, ...(rule ? { rule } : {}) }; };
    if (rule && isSignInOrPayment(exchange.url)) return without('sign_in_address');
    if (bytes > (rule ? rule.maxBytes : this.log.settings.maxBodyKb * 1024 * CUT_FROM)) return without('too_large');
    if (rule && visit.kept >= rule.maxVisitBytes) return without('over_limit');
    const got = await this.call('Network.getResponseBody', { requestId: exchange.requestId }, exchange.sid, BODY_TIMEOUT_MS).catch(() => undefined) as { body: string; base64Encoded: boolean } | undefined;
    // The document went away before its answer could be read.
    if (!got) return without('gone');
    const content = Buffer.from(got.body, got.base64Encoded ? 'base64' : 'utf8');
    if (rule && content.length > rule.maxBytes) return without('too_large', content.length);
    if (rule) {
      if (visit.kept + content.length > rule.maxVisitBytes) return without('over_limit', content.length);
      // Reserve space across compression, but a dropped body must not count as saved.
      visit.kept += content.length;
      const body = await this.store(content, { type: exchange.mime, max: rule.maxBytes, scope: 'content' });
      if ('dropped' in body) { visit.kept -= content.length; visit.notKept++; }
      else visit.answers++;
      return { body, rule };
    }
    return { body: await this.store(content, { type: exchange.mime, scope: 'answer' }) };
  }

  /** What a refused request has said by now. Only this command gives the part of an answer whose end has not come. */
  private async answerSoFar(exchange: Exchange): Promise<{ body: Body; rule?: undefined } | undefined> {
    if ((exchange.status ?? 0) < 400) return undefined;
    const got = await this.call('Network.streamResourceContent', { requestId: exchange.requestId }, exchange.sid, BODY_TIMEOUT_MS).catch(() => undefined) as { bufferedData?: string } | undefined;
    return { body: got?.bufferedData ? await this.store(Buffer.from(got.bufferedData, 'base64'), { type: exchange.mime, scope: 'answer' }) : { size: 0, dropped: 'gone' } };
  }

  /** A request that a page sent as it was left; the browser says nothing else about it. */
  private leftBehind(sid: string, params: any): void {
    const { request, tab } = params as { request: any; tab: Tab }, requestId = `left:${params.requestId}`;
    if (!isNetwork(request?.url)) return;
    const exchange: Exchange = {
      requestId, sid, startedAt: Date.now(), clock: 0, from: params.from, type: params.resourceType, method: request.method, url: request.url, isDocument: false,
      headers: request.headers ?? {}, ...postData(request), target: tab.target, ...(params.visit ? { visit: params.visit } : {}), leaving: true
    };
    this.track(exchange, tab);
    this.finish(exchange);
  }

  private socket(sid: string, session: Session, params: any): void {
    if (!isNetwork(params.url) || this.source.isOwnPage?.(params.url)) return;
    const { tab } = session;
    this.track({
      requestId: params.requestId, sid, startedAt: Date.now(), clock: 0, from: session.origin, type: 'WebSocket', method: 'GET', url: params.url, isDocument: false, headers: {},
      target: tab.target, ...(tab.current.id ? { visit: tab.current.id } : {}), sentFrames: [0, 0], receivedFrames: [0, 0]
    }, tab);
  }

  private socketEvent(method: string, params: any): void {
    const socket = this.open.get(params.requestId);
    if (!socket) return;
    if (method === 'Network.webSocketWillSendHandshakeRequest') { socket.headers = params.request?.headers ?? {}; socket.startedAt = Math.round((params.wallTime ?? socket.startedAt / 1000) * 1000); return; }
    if (method === 'Network.webSocketHandshakeResponseReceived') { this.openSocket(socket, params.response); return; }
    if (method === 'Network.webSocketFrameError') { socket.error = String(params.errorMessage ?? 'failed'); return; }
    if (method === 'Network.webSocketClosed') { if (!socket.rowId) this.openSocket(socket); this.endSocket(socket); return; }
    const answer = method === 'Network.webSocketFrameReceived';
    if (!answer && method !== 'Network.webSocketFrameSent' || !params.response) return;
    const { opcode, payloadData = '' } = params.response, content = Buffer.from(payloadData, opcode === 2 ? 'base64' : 'utf8'), total = answer ? socket.receivedFrames! : socket.sentFrames!;
    total[0]++; total[1] += content.length;
    if (total[0] > FRAMES_KEPT) return;
    const tab = this.owner.get(socket)!.tab, { profile } = tab;
    const rule = answer && this.log.mayKeep(profile) && !isSignInOrPayment(socket.url) ? this.log.rules.match({ profile, target: socket.target, url: socket.url, mime: /^\s*[[{]/.test(payloadData) ? 'json' : 'text' }) : undefined;
    if (answer && !rule) return;
    const at = Date.now(), of = socket.rowId ?? '';
    void this.store(content, { ...(rule ? { scope: 'content' as const } : {}) }).then(body => this.write(tab, socket.visit, { k: 'f', at, of, ...(answer ? { answer: true } : {}), size: content.length, body }), () => undefined);
  }

  private openSocket(socket: Exchange, response?: any): void {
    const tab = this.owner.get(socket)!.tab;
    socket.rowId = this.write(tab, socket.visit, {
      k: 'x', at: socket.startedAt, from: socket.from, type: 'WebSocket', method: 'GET', url: this.address(socket.url), sent: redactHeaders(socket.headers),
      ...(response ? { status: response.status, received: redactHeaders(response.headers) } : {}), ...(socket.error ? { error: socket.error } : {})
    });
  }

  private endSocket(socket: Exchange): void {
    this.open.delete(socket.requestId);
    const tab = this.owner.get(socket)!.tab;
    this.write(tab, socket.visit, { k: 'e', at: Date.now(), of: socket.rowId!, sent: socket.sentFrames!, received: socket.receivedFrames! });
  }
}
