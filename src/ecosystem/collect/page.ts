import { readFileSync } from 'node:fs';
import type { Page, Request, Response } from 'playwright-core';
import type { BrowserRuntime } from '../../browser/BrowserRuntime.js';
import { isActiveChallengeStatus } from '../../browser/perception/readOutcome.js';
import { whileAnswering } from '../../browser/session/answering.js';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import type { RowsPlace } from '../../core/plaza/sitePack.js';
import type { FieldRule } from '../../core/plaza/values.js';
import { WaymarkError } from '../../errors.js';
import { ledAway, questionsFor, type CollectPage, type Held, type Look, type Looked, type Seen } from './read.js';
import type { Row } from './store.js';
import { progress } from './cursor.js';

/**
 * A look at a page with the real browser (#330). Everything goes through the runtime, so the humanised navigation, the
 * pace, the challenge broker and the evidence are those of any other visit. Waymark asks no address itself: what is read
 * is what the page loaded, holds or shows.
 */

const LOOK_MS = 400, LOOK_MOST_MS = 1600;
/** A list that has begun to show is looked at again until it stops growing for this long. */
const SETTLE_MS = 700;
/** How often a page that shows nothing yet is asked whether a check stands before it. */
const RECHECK_MS = 2000;
/** Once a page has loaded and its scripts have fetched nothing for so long, it shows no more. One that came with an error is given far less. */
const STILL_MS = 7000, REFUSED_MS = 2500;
/** Pictures and films come all the time and add nothing to a list. */
const NEWS: ReadonlySet<string> = new Set(['document', 'script', 'xhr', 'fetch']);
/** An address has at least this long to open, however little of the look is left. */
const OPEN_MS = 5000;
/** A page that says nothing for so long hangs. */
const SILENT_MS = 15_000;
/** What a cleared page may take to show itself before it is opened anew. */
const AFTER_CLEARED_MS = 6000;
/** Signs of a page's text; a law or a long document has fewer. */
const WHOLE_TEXT = 1_000_000;
/** What a read calls a page that is the page (readOutcome.ts), also where its address has moved. */
const THE_PAGE: ReadonlySet<string> = new Set(['content', 'media_only', 'identity_mismatch']);
const STATE_PATH = /^[A-Za-z_$][\w$]*(?:\.[\w$]+)*$/;
const sleep = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const pathOf = (url: string) => URL.canParse(url) ? new URL(url).pathname : url;
const quietly = async <T>(work: () => Promise<T>): Promise<T | undefined> => { try { return await work(); } catch { return undefined; } };

/** JSON of a site, also with the guard some put before it so that no other page can run it. */
function parsed(text: string | null | undefined): unknown {
  const bare = (text ?? '').trim().replace(/^(?:\)\]\}'|for \(;;\);|while\(1\);)\s*,?\s*/, '');
  if (!/^[[{]/.test(bare)) return undefined;
  try {
    if (!/\d{16,}\s*[,}\]]/.test(bare)) return JSON.parse(bare);
    return JSON.parse(bare, (_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source) ? context.source : value);
  } catch { return undefined; }
}

/** Runs in the page. What refers to itself is left out where it closes the circle, as JSON has no way to say it. */
const stateAt = (path: string): string | undefined => {
  const found = path.split('.').reduce<unknown>((item, key) => item && typeof item === 'object' ? (item as Record<string, unknown>)[key] : undefined, globalThis as unknown), above: unknown[] = [];
  if (!found || typeof found !== 'object') return undefined;
  return JSON.stringify(found, function (this: unknown, _key, value: unknown) {
    if (typeof value === 'bigint') return String(value);
    if (!value || typeof value !== 'object') return value;
    while (above.length && above.at(-1) !== this) above.pop();
    if (above.includes(value)) return undefined;
    above.push(value);
    return value;
  });
};

/** Runs in the page: a feed as the browser has read it. One that was sent as plain text is read here. No function in it has a name, as the tests run it through a compiler that would wrap it. */
const feedIn = (): { title?: string; items: Array<Record<string, string>> } => {
  const doc = document instanceof XMLDocument ? document : new DOMParser().parseFromString(document.body?.innerText ?? '', 'text/xml');
  const items = [...doc.querySelectorAll('item, entry')].map(item => {
    const row: Record<string, string> = {};
    for (const part of item.children) {
      const name = part.localName, link = name === 'link' && (part.getAttribute('rel') ?? 'alternate') === 'alternate' ? part.getAttribute('href') : null;
      const text = ((name === 'author' ? part.querySelector('name') : null) ?? part).textContent?.trim() || link;
      if (text && !(name in row)) row[name] = text;
    }
    // What a feed counts stands in attributes, and one below the other: <media:community><media:statistics views="325137"/>.
    for (const part of item.querySelectorAll('*')) {
      if (!part.childElementCount && part.textContent?.trim() && !(part.localName in row)) row[part.localName] = part.textContent.trim();
      for (const { name, value } of part.attributes) if (!(`${part.localName}@${name}` in row)) row[`${part.localName}@${name}`] = value;
    }
    return row;
  });
  return { title: doc.querySelector('channel > title, feed > title')?.textContent?.trim() || undefined, items };
};

/** Runs in the page: where a site says its feed is. */
const feedOf = (): string | undefined => document.querySelector<HTMLLinkElement>('link[rel~="alternate"][type="application/rss+xml"], link[rel~="alternate"][type="application/atom+xml"]')?.href;

/** Runs in the page: with what the site answered. A browser that does not say it has 0. */
const statusOf = (): number | undefined => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming & { responseStatus?: number } | undefined)?.responseStatus || undefined;

interface Answer { path: string; text: string; json: unknown }

export class RuntimeCollectPage implements CollectPage {
  private readonly warmed = new Set<string>();

  /** `own`: a visitor of the collector, whose captchas nobody is asked to solve: the next visitor goes on instead. */
  constructor(private readonly runtime: BrowserRuntime, private readonly broker: Pick<ChallengeBroker, 'recheck' | 'command'>, readonly id: number, private readonly own: boolean) {}

  async look(ask: Look): Promise<Looked> {
    const page = await this.runtime.getPage(this.id), until = Date.now() + ask.timeoutMs, answers: Answer[] = [];
    const prefixes = ask.places.flatMap(({ place }) => place.response ?? []);
    const pending = new Set<Request>(), activity = { at: Date.now(), generation: 0, bodies: 0, pending };
    const request = (req: Request) => {
      const kind = req.resourceType();
      if (!NEWS.has(kind)) return;
      // Background polling is not a dependency. Only the pack's data paths can keep a fetch open.
      if (kind === 'fetch' || kind === 'xhr') {
        if (!prefixes.some(prefix => pathOf(req.url()).startsWith(prefix)) || req.headers?.().accept?.includes('text/event-stream')) return;
      }
      if (kind === 'document' && req.isNavigationRequest() && mainDocument(page, req)) {
        activity.generation++;
        answers.length = activity.bodies = 0;
        pending.clear();
      } else if (!(ask.mine?.(req.url()) ?? (new URL(req.url()).origin === new URL(ask.url).origin))) return;
      pending.add(req);
      activity.at = Date.now();
    };
    const finish = (req: Request) => { if (pending.delete(req)) activity.at = Date.now(); };
    const listen = async (response: Response) => {
      const { pathname } = new URL(response.url()), path = prefixes.find(prefix => pathname.startsWith(prefix));
      if (!path || response.headers?.()['content-type']?.includes('text/event-stream')) return;
      const generation = activity.generation;
      activity.bodies++;
      const text = await quietly(() => response.text());
      if (generation !== activity.generation) return;
      activity.bodies--;
      activity.at = Date.now();
      if (text !== undefined) answers.push({ path, text, json: parsed(text) });
    };
    page.on('request', request);
    page.on('requestfinished', finish);
    page.on('requestfailed', finish);
    page.on('response', listen);
    try {
      // Playwright waits for ever for a page that is busy or goes on to an address that does not answer (#284). An opening has a limit of its own.
      return await whileAnswering(page, { signal: ask.signal, documentBy: since => Math.max(until, since + OPEN_MS) + 1000, silentMs: SILENT_MS }, async () => {
        if (ask.warm && !this.warmed.has(ask.warm)) { this.warmed.add(ask.warm); await this.go(ask.warm, until, ask.answerMs); await sleep(1000 + Math.random() * 1500); }
        const reached = await this.go(ask.url, until, ask.answerMs);
        if (reached.unreachable) return { held: [], url: ask.url, unreachable: reached.unreachable };
        return await this.watch(page, ask, until, answers, reached.status, activity);
      });
    } finally {
      page.off('response', listen);
      page.off('request', request);
      page.off('requestfinished', finish);
      page.off('requestfailed', finish);
    }
  }

  /** The way there failed, which says nothing of the site. */
  private async go(url: string, until: number, answerMs?: number): Promise<{ status?: number; unreachable?: string }> {
    try {
      const reached = await this.runtime.navigateAction(this.id, 'url', url, { deadlineMs: Math.max(OPEN_MS, until - Date.now()), commitTimeoutMs: answerMs }) as { httpStatus?: number; outcome?: string };
      if (reached.outcome === 'download') return { unreachable: 'the address is a file and not a page' };
      return { status: reached.httpStatus };
    } catch (error) {
      // What comes after the first line is how the browser went there.
      if (error instanceof WaymarkError && ['NAVIGATION_FAILED', 'TIMEOUT', 'EGRESS_DEGRADED'].includes(error.code)) return { unreachable: error.message.split('\n')[0].slice(0, 200) };
      throw error;
    }
  }

  private async watch(page: Page, ask: Look, until: number, answers: Answer[], status: number | undefined, activity: { at: number; generation: number; bodies: number; pending: Set<Request> }): Promise<Looked> {
    let generation = activity.generation, checkedAt = 0, reopened = false, led = !ask.places.some(({ place }) => place.state), clearedAt = 0, loadedAt = 0, at = page.url(), pause = LOOK_MS, wantsFeed = ask.places.some(({ place }) => place.feed), doors = ask.doors ?? [], through = false;
    const loaded = async () => await quietly(() => page.evaluate(() => document.readyState)) === 'complete';
    const now = async (): Promise<Seen> => {
      const held = await Promise.all(ask.places.map(item => this.hold(page, item, answers, ask.scroll)));
      // A single scroll may prefetch several pages. Keep the original answers but project only the requested depth.
      const list = ask.cursor && held.at(ask.cursor.on === 'related' ? -1 : 0);
      if (list?.data) list.data = list.data.slice(0, ask.pages ?? 1);
      return { held, url: page.url(), title: await quietly(() => page.title()), status: await quietly(() => page.evaluate(statusOf)) ?? status };
    };
    // The first text of a page is often half of it, so it counts once the page has loaded, or brings nothing more.
    const text = ask.places.some(({ place }) => place.text), whole = () => !text || loadedAt > 0 || Date.now() - Math.max(activity.at, begun) > STILL_MS, begun = Date.now();
    for (let seen = await now(); ; seen = await now()) {
      if (generation !== activity.generation) { generation = activity.generation; loadedAt = 0; status = undefined; }
      loadedAt ||= await loaded() ? Date.now() : 0;
      const settledFor = () => loadedAt ? Date.now() - Math.max(loadedAt, activity.at) : 0;
      if (whole() && ask.enough(seen) && (settledFor() > REFUSED_MS || Date.now() >= until || !ask.odd?.(seen))) {
        const first = await this.settled(seen, now, ask, until);
        const result = await this.more(page, first, now, ask, until);
        return { ...result, raw: await this.raw(page, ask, answers) };
      }
      const door = ask.mine?.(page.url()) === false ? undefined : await this.doorOf(page, doors);
      if (door) {
        doors = doors.filter(item => item !== door);
        await quietly(() => this.runtime.act({ page: this.id, kind: 'click', find: { selector: door.press }, deadlineMs: 10_000 } as never));
        [through, loadedAt] = [true, 0];
        continue;
      }
      // Behind some of them is the front of the site, and not the page that was asked for.
      if (through && ledAway(ask.url, page.url()) && await loaded()) { through = false; status = (await this.go(ask.url, until)).status; loadedAt = 0; continue; }
      // A site is known by its address, and its feed by what the page says of it.
      const feed = wantsFeed && await quietly(() => page.evaluate(feedOf));
      if (feed) { wantsFeed = false; status = (await this.go(feed, until)).status; loadedAt = 0; continue; }
      // Some sites lead a new visitor through a page of their own first.
      if (page.url() !== at) { at = page.url(); loadedAt = 0; }
      loadedAt ||= await loaded() ? Date.now() : 0;
      // A script may lead on to another address of the site, such as from an old name of a channel. What the window holds is then still of the page before.
      if (!led && loadedAt && pathOf(at) !== pathOf(ask.url) && ask.mine?.(at) !== false) { led = true; status = (await this.go(at, until)).status; loadedAt = 0; continue; }
      const refused = (seen.status ?? 200) >= 400 || seen.held.some(({ denied }) => denied);
      const waiting = activity.pending.size || activity.bodies || ask.waitForAnswer && ask.places.some(({ place }) => place.response && !answers.some(answer => answer.path === place.response));
      if (Date.now() >= until || (refused ? settledFor() > REFUSED_MS : !waiting && settledFor() > STILL_MS)) {
        const waitedFor = refused ? 'refusal' : Date.now() < until ? 'quiet' : activity.bodies ? 'body' : activity.pending.size ? 'requests' : waiting ? 'answer' : 'deadline';
        return { ...await this.nothing(page, ask, answers, seen), waitedFor };
      }
      if (Date.now() - checkedAt >= RECHECK_MS) {
        checkedAt = Date.now();
        const check = await this.check();
        if (check === 'stands') return { ...seen, waitedFor: 'challenge', challenge: 'challenge', raw: await this.raw(page, ask, answers) };
        if (check === 'cleared') clearedAt ||= Date.now();
        // Somebody is at it, or what it stood before is still to come.
        if (check === 'works' || clearedAt && !reopened) loadedAt = 0;
      }
      // Some sites go on by themselves after a captcha, others leave the visitor on an empty page.
      if (clearedAt && !reopened && Date.now() - clearedAt > AFTER_CLEARED_MS) { reopened = true; loadedAt = 0; status = (await this.go(ask.url, until)).status; }
      // To look costs time, of the page and of Waymark, and most pages show themselves at the first looks.
      pause = Math.min(LOOK_MOST_MS, pause * 1.5);
      await sleep(Math.min(pause, Math.max(0, until - Date.now())));
    }
  }

  private async more(page: Page, first: Seen, now: () => Promise<Seen>, { cursor, pages = 1 }: Look, until: number): Promise<Looked> {
    if (!cursor || pages <= 1) return first;
    const list = (item: Seen) => item.held.at(cursor.on === 'related' ? -1 : 0);
    let seen = first;
    while (Date.now() < until) {
      const data = list(seen)?.data ?? [], state = progress(data, cursor, pages);
      if (state !== 'next') return { ...seen, cursorStop: state };
      const dy = page.viewportSize()?.height ?? await quietly(() => page.evaluate(() => innerHeight));
      const step = dy && await quietly(() => this.runtime.act({ page: this.id, kind: 'scroll', dy, changes: false, deadlineMs: until - Date.now() } as never)) as { scrolled?: { dy: number } } | undefined;
      if (!step) return { ...seen, cursorStop: 'blocked' };
      const end = Math.min(until, Date.now() + STILL_MS);
      do {
        await sleep(Math.min(SETTLE_MS, Math.max(0, end - Date.now())));
        const next = await now();
        if (next.url !== first.url || (next.status ?? 0) >= 400 || list(next)?.denied) return { ...seen, cursorStop: 'blocked' };
        if ((list(next)?.data?.length ?? 0) > data.length) { seen = next; break; }
      } while (Date.now() < end && !step.scrolled?.dy);
      if ((list(seen)?.data?.length ?? 0) === data.length && !step.scrolled?.dy) return { ...seen, cursorStop: 'stalled' };
    }
    return { ...seen, cursorStop: 'deadline' };
  }

  /** The door that stands there: some have an address of their own, others that of the page behind them, so its button tells. */
  private async doorOf(page: Page, doors: NonNullable<Look['doors']>) {
    const at = page.url().replace(/^https?:\/\//, '');
    for (const door of doors) if (new RegExp(door.at, 'iu').test(at) && await quietly(() => page.locator(door.press).count())) return door;
    return undefined;
  }

  /** `works`: somebody or something is at it, or it passes by itself. */
  private async check(): Promise<'none' | 'works' | 'cleared' | 'stands'> {
    const job = await quietly(() => this.broker.recheck(this.id));
    if (!job) return 'none';
    if (!isActiveChallengeStatus(job.status)) return 'cleared';
    if (job.status === 'detected' || job.status === 'ocr_running') return 'works';
    // A visitor of the collector gives way to the next one, and nobody is called for it.
    if (this.own) await quietly(() => this.broker.command('cancel', job.id, 'The collector goes on with another visitor'));
    return 'stands';
  }

  /** A list that is still being filled is read again until it has stopped growing, and a text until it says the same twice. What the document brought with it is all there. */
  private async settled(first: Seen, now: () => Promise<Seen>, { places }: Look, until: number): Promise<Seen> {
    const text = places.some(({ place }) => place.text);
    if (!text && !places.some(({ place }) => place.each && place.each !== 'html' || place.response)) return first;
    const count = (seen: Seen) => seen.held.reduce((sum, held) => sum + (held.answers?.length ?? 0) + (held.data?.length ?? 0), 0), said = ({ held }: Seen) => held[0]?.answers?.[0]?.text;
    let seen = first;
    for (let round = 0; round < 5; round++) {
      if (Date.now() + SETTLE_MS > until) break;
      await sleep(SETTLE_MS);
      const next = await now(), done = text ? said(next) === said(seen) : count(next) <= count(seen);
      seen = next;
      if (done) break;
    }
    return seen;
  }

  private async hold(page: Page, { place, fields }: { place: RowsPlace; fields: Record<string, FieldRule> }, answers: Answer[], scrolls = 0): Promise<Held> {
    if (place.response) {
      const mine = answers.filter(({ path }) => path === place.response), data = mine.flatMap(({ json }) => json ? [json] : []);
      return { data, ...(mine.length && !data.length ? { denied: true } : {}) };
    }
    if (place.state) {
      if (!STATE_PATH.test(place.state)) throw new WaymarkError('USAGE', `"${place.state}" is no path into the page's state.`, { reason: 'STATE_PATH' });
      const state = parsed(await quietly(() => page.evaluate(stateAt, place.state!)));
      return { data: state === undefined ? [] : [state] };
    }
    if (place.feed) { const feed = await quietly(() => page.evaluate(feedIn)); return { data: feed?.items.length ? [feed] : [] }; }
    if (place.script) return { ...(place.schemaOffer ? { shown: await quietly(() => page.evaluate(() => document.body?.innerText)) } : {}), data: (await quietly(() => page.locator(place.script!).allTextContents()) ?? []).flatMap(text => parsed(text) ?? []) };
    if (place.text) {
      // A check, a sign-in and an error have a text too.
      const seen = await quietly(() => this.runtime.read(this.id, WHOLE_TEXT, 'markdown', { bare: true })) as { text?: string; outcome?: string } | undefined;
      return { answers: seen?.text && THE_PAGE.has(seen.outcome ?? 'content') ? [{ text: seen.text }] : [] };
    }
    if (!place.each) return {};
    const seen = await quietly(() => this.runtime.extract(this.id, { each: place.each, fields: questionsFor(fields), ...(scrolls ? { scrolls } : {}) }));
    return { answers: (seen?.items ?? []).map(({ values }) => values as Row) };
  }

  /** Nothing of what was looked for: what is there instead. */
  private async nothing(page: Page, ask: Look, answers: Answer[], seen: Seen): Promise<Looked> {
    const matched = (await Promise.all(ask.refusals.map(async selector => (await quietly(() => page.locator(selector).count()) ?? 0) > 0 ? selector : ''))).filter(Boolean);
    const is = await quietly(() => this.runtime.read(this.id, 2000)) as { outcome?: string; evidence?: { reason?: string } } | undefined, why = is?.outcome === 'content' ? undefined : is?.evidence?.reason;
    const elsewhere = ledAway(ask.url, seen.url);
    return {
      ...seen, matched, raw: await this.raw(page, ask, answers), ...(why ? { why } : {}),
      ...(is?.outcome === 'network' ? { unreachable: why ?? 'the page did not load' } : is?.outcome === 'challenge' ? { challenge: 'challenge' } : is?.outcome === 'login_wall' ? { instead: 'sign-in' as const } : is?.outcome === 'unavailable' || elsewhere ? { instead: 'gone' as const } : {})
    };
  }

  /** What the site sent, whole: its answers where those were read, else the page. */
  private async raw(page: Page, ask: Look, answers: Answer[]): Promise<Row> {
    if (answers.length && ask.places.every(({ place }) => place.response)) return { answers: answers.map(({ path, text }) => ({ path, text })) };
    return { ...(answers.length ? { answers: answers.map(({ path, text }) => ({ path, text })) } : {}), html: await quietly(() => page.content()) };
  }

  async screenshot(): Promise<Buffer | undefined> {
    const shot = await quietly(() => this.runtime.screenshot(this.id, { format: 'png' })) as { path?: string } | undefined;
    return shot?.path ? readFileSync(shot.path) : undefined;
  }
}

function mainDocument(page: Page, request: Request): boolean {
  // A navigation request can arrive before its frame exists.
  try { return request.frame() === page.mainFrame(); } catch { return false; }
}
