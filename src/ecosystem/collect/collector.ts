import { addressOf, waysTo, type Target } from '../../core/plaza/addresses.js';
import type { SitePackRef } from '../../core/plaza/sitePack.js';
import { abortableSleep } from '../../core/abortRegistry.js';
import { WaymarkError } from '../../errors.js';
import { NO_WAY, readTarget, type CollectPage, type Finding, type FindingKind } from './read.js';

/**
 * Goes through the targets of one run (#330). Several visitors work side by side, each a profile without sign-ins behind
 * an exit of its own. What a site answers one of them says little about the page: many exits are refused whatever they
 * ask for. So a target is given up only when enough different exits agree on what it is, or when a visitor that has just
 * read another page of that site finds nothing on this one.
 */

/** Where a visitor leaves. `id` names the exit in the ledger of visits (`pool:<node>`). */
export interface Exit { id: string; country?: string }
/** Why a visitor cannot go anywhere: no exit will do there now, or none answers at all. */
export const RESTING = 'every exit is resting there', NO_EXIT = 'no exit answers now';
/** How welcome an exit is for what is to be read next; undefined: not at all. */
export type Worth = (exit: Exit) => number | undefined;

export interface Visitor {
  /** The profile. */
  readonly name: string;
  exit(): Exit | undefined;
  /** Leaves where `worth` allows it: from where it is, if that will do, and else, or with `leave`, through another exit as somebody new. Else why there is none. `language`: what its browser asks for. */
  settle(worth: Worth, leave: boolean, language?: string): Promise<true | typeof RESTING | typeof NO_EXIT>;
  page(): Promise<CollectPage>;
  /** Starts anew where it is: its browser or its tab is gone. */
  renew(): Promise<void>;
  /** Closes its browser. The next run may have it. */
  leave(): Promise<void>;
}

/** What became of a target that no visitor was sent to: nobody got to it, its site had let nobody in, or no exit answers at all. */
export type Kind = FindingKind | 'late' | 'shut' | 'no-exit';
export interface Attempt { kind: FindingKind; why?: string; exit?: string; country?: string }
export interface Collected extends Omit<Finding, 'kind'> { kind: Kind; target: Target; at: string; tried: Attempt[]; country?: string; source?: import('./store.js').Source }

export interface CollectorPorts {
  packOf(id: string): SitePackRef | undefined;
  /** What links may lead to in this run, for a short one that only the site can tell. */
  linkTarget(url: string): Target | undefined;
  visitor(): Promise<Visitor>;
  lanes: Lanes;
  /** The turn at a site, and the pause between two of its pages. Throws SITE_PACED where the site has had enough of this exit. */
  enter(url: string, visitor: Visitor): Promise<void>;
  /** A visitor goes to another site, so others may come to the one it was on. */
  moved(visitor: Visitor): void;
  resting(url: string, exit: string): boolean;
  /** The site refused this exit: nobody comes there through it for a while. */
  rest(url: string, exit: string, visitor: string, reason: string): void;
  /** The share of visits from a country that this site answered lately, from 0 to 1. */
  welcome(site: string, country: string | undefined): number;
  /** Where this target was last read from. Prices and texts differ by country, so it is asked from there again if that can be. */
  lastFrom(target: Target): string | undefined;
  /** Whether an answer can be held against the ones before it. A price in another currency cannot. */
  suits(target: Target, rows: Finding['rows']): boolean;
  /** Every answer, refused ones too, before anything is made of it. */
  onAnswer(target: Target, attempt: Attempt, finding: Finding): void;
  /** `target`: as it was asked for. */
  onDone(target: Target, collected: Collected): void;
}
export interface CollectorLimits { tries: number; deadline: number; signal: AbortSignal; pageMs?: number; pages?: number; stopAtGate?: boolean }

/** A slow page behind a slow exit takes half of it. */
const PAGE_MS = 45_000;
/** A server that has said nothing by then will not say it to this exit: of 334 pages that came through public nodes one took longer than 12 s. The last exit that is asked has all the time there is. */
const ANSWER_MS = 15_000;
/** So many exits have to say the same before it is taken for what the page is. */
const AGREE: Readonly<Record<FindingKind, number>> = { read: 1, empty: 2, gone: 2, 'sign-in': 3, unread: 3, refused: Infinity, unreachable: Infinity };
/** What speaks for the site rather than for one page of it. */
const OF_THE_SITE: ReadonlySet<Kind> = new Set(['refused', 'sign-in', 'unreachable']);
/** After so many targets of a site, none of them read, the others are not tried in this run. */
const SHUT_AFTER = 2;
const PREFERRED = 2;
/** An exit that reached none of so many hosts comes after all others. One host that does not answer says nothing of the exit. */
const DEAD_AFTER = 2, LAST_CHOICE = -10;
/** So many more visitors are sent for an answer that suits when there is one already. It is better than none, and each takes a quarter of a minute. */
const FOR_A_BETTER = 3;

/** Errors that the next try meets again: the person stopped or paused Waymark, or something is set up wrongly. */
const ENDS_THE_RUN: ReadonlySet<string> = new Set(['USAGE', 'PAUSED', 'USER_ABORTED', 'TASK_STOPPED', 'ACCESS_DENIED']);
/** Errors that say that this visitor cannot go on. The others can. */
const ENDS_THE_LANE: ReadonlySet<string> = new Set(['SITE_DEADLOCK', 'EXIT_IN_USE']);

const codeOf = (error: unknown) => error instanceof WaymarkError ? error.code : (error as { code?: string } | undefined)?.code;
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200);
const waitOf = (error: unknown) => { const wait = error instanceof WaymarkError ? Number(error.data.retryAfterMs ?? error.data.retryAfter) : NaN; return Number.isFinite(wait) ? Math.max(1000, wait) : 1000; };
/** This computer has no room for one more just now, which says nothing of the page or of the way to it. */
const FULL: ReadonlySet<string> = new Set(['ENGINE_BUSY', 'HOST_STARVED']);
/** A visitor makes room for the others, and its target goes back to the front of the line. */
class GivesWay extends Error {}
const ended = (kind: Kind) => kind === 'read' || kind === 'empty';
const hostOf = (url: string) => URL.canParse(url) ? new URL(url).hostname : url;

/** Places for visitors that are at work at the same time, for all runs together. */
export class Lanes {
  private busy = 0;
  /** Runs that have no visitor at all yet. */
  private queued = 0;
  private started: number[] = [];
  private closedUntil = 0;

  /** `freeMb`: what the computer has to spare. A browser with a page takes up to a gigabyte, which shows only once it is at work. */
  constructor(private readonly most: () => number, private readonly freeMb: () => Promise<number> = async () => Infinity, private readonly spareMb = 1024, private readonly pollMs = 500) {}

  private take(): () => void {
    let held = true;
    this.busy++;
    this.started.push(Date.now());
    return () => { if (held) { held = false; this.busy--; } };
  }

  /** The first place of a run. Runs that have several give one up for it (`wanted`), so it waits for a page and not for a whole run. Undefined: its time was over before there was one. */
  async first(signal: AbortSignal, deadline: number): Promise<(() => void) | undefined> {
    this.queued++;
    try {
      while (this.busy >= Math.max(1, this.most())) {
        signal.throwIfAborted();
        if (Date.now() >= deadline) return undefined;
        await new Promise(resolve => { setTimeout(resolve, this.pollMs); });
      }
      return this.take();
    } finally { this.queued--; }
  }
  get wanted(): boolean { return this.queued > 0; }

  /** The computer was too slow for as many as there are. */
  full(forMs = 30_000): void { this.closedUntil = Date.now() + forMs; }

  /** One more, once there is room for it. Undefined when it is no longer needed by then. */
  async another(needed: () => boolean): Promise<(() => void) | undefined> {
    while (needed()) {
      this.started = this.started.filter(at => Date.now() - at < 5000);
      const starting = this.started.length;
      if (!this.queued && Date.now() >= this.closedUntil && this.busy < this.most() && await this.freeMb() >= this.spareMb * (starting + 1) && needed() && this.busy < this.most()) return this.take();
      await new Promise(resolve => { setTimeout(resolve, this.pollMs); });
    }
    return undefined;
  }
}

export class Collector {
  private readonly queue: Target[];
  private readonly done = new Map<Target, Collected>();
  /** Exits that read something at a site in this run, by site. */
  private readonly proven = new Map<string, Set<string>>();
  /** The hosts an exit did not reach since it last carried a page. */
  private readonly lost = new Map<string, Set<string>>();
  /** Exits a site has had enough of, as `site exit`. */
  private readonly worn = new Set<string>();
  /** Targets of a site that were not read, as long as none was. */
  private readonly missed = new Map<string, Kind[]>();
  private readonly at = new Map<Visitor, string>();

  /** `targets` in the order they are to be read in. */
  constructor(targets: readonly Target[], private readonly ports: CollectorPorts, private readonly limits: CollectorLimits) { this.queue = [...targets]; }

  /**
   * What became of each target. When one lane fails the others go on with its target. What nobody could go on with is
   * left for the next run, and the error is thrown only where nothing was read, or where it concerns the whole run and
   * something is left: what one visitor met says nothing against pages that the others have read.
   */
  async run(): Promise<Map<Target, Collected>> {
    const { signal, deadline } = this.limits, { lanes } = this.ports, needed = () => this.queue.length > 0 && !signal.aborted, failed: unknown[] = [];
    const lane = async (release: () => void, only: boolean) => { try { await this.work(only); } catch (error) { if (!(error instanceof GivesWay)) failed.push(error); } finally { release(); } };
    const more = async () => { for (let release; !failed.length && (release = await lanes.another(needed));) await lane(release, false); };
    let first = await lanes.first(signal, deadline);
    if (first) await Promise.all([lane(first, true), ...Array.from({ length: Math.max(0, this.queue.length - 1) }, more)]);
    // The visitor that gave way, or that failed, may have been the last one.
    while (needed() && failed.length < 2 && (first = await lanes.first(signal, deadline))) await lane(first, true);
    signal.throwIfAborted();
    const whole = this.queue.length ? failed.find(error => ENDS_THE_RUN.has(codeOf(error) ?? '')) : undefined;
    if (whole || failed.length && !this.done.size) throw whole ?? failed[0];
    for (const target of this.queue.splice(0)) this.end(target, { kind: 'late', rows: [], target, at: new Date().toISOString(), tried: [], ...(failed.length ? { why: messageOf(failed[0]) } : {}) });
    return this.done;
  }

  private end(target: Target, collected: Collected): void {
    this.done.set(target, collected);
    this.note(target.site, collected.kind);
    this.ports.onDone(target, collected);
  }

  /** `only`: this run has no other visitor for certain. One of several makes room for a run that has none. */
  private async work(only: boolean): Promise<void> {
    const visitor = await this.ports.visitor();
    let target: Target | undefined;
    try {
      while (!this.limits.signal.aborted && (only || !this.ports.lanes.wanted) && (target = this.next(visitor))) {
        const before = this.at.get(visitor);
        if (before !== undefined && before !== target.site) this.ports.moved(visitor);
        this.at.set(visitor, target.site);
        const asked = target, collected = await this.one(asked, visitor);
        target = undefined;
        this.end(asked, collected);
      }
    } catch (error) {
      if (target) this.queue.unshift(target);
      throw error;
    } finally {
      this.at.delete(visitor);
      await visitor.leave();
    }
  }

  /** What a visitor takes next: more of a site that lets it in, else a site where nobody is, else what is first. */
  private next(visitor: Visitor): Target | undefined {
    const site = this.at.get(visitor), exit = visitor.exit()?.id ?? '', others = new Set([...this.at].filter(([other]) => other !== visitor).map(([, at]) => at));
    const find = (fits: (target: Target) => boolean) => this.queue.findIndex(fits);
    const own = site !== undefined && this.proven.get(site)?.has(exit) ? find(target => target.site === site) : -1, free = own >= 0 ? own : find(target => !others.has(target.site));
    return this.queue.splice(Math.max(0, free), 1)[0];
  }

  private note(site: string, kind: Kind): void {
    if (ended(kind)) this.missed.set(site, []);
    else if (kind !== 'shut' && kind !== 'late' && kind !== 'no-exit' && !this.proven.has(site)) this.missed.set(site, [...this.missed.get(site) ?? [], kind]);
  }

  /** A site that let nobody in, twice, lets the next one not in either: a run does not wear out all exits on it. */
  private shut(site: string): boolean {
    const missed = this.missed.get(site) ?? [];
    return !this.proven.has(site) && missed.filter(kind => OF_THE_SITE.has(kind)).length >= SHUT_AFTER;
  }

  private worth(target: Target, url: string, tried: Attempt[]): Worth {
    const { site, pack } = target, { prefer, avoid } = this.ports.packOf(pack)?.sitePack.access ?? {}, before = this.ports.lastFrom(target);
    return ({ id, country }) => {
      if (this.worn.has(`${site} ${id}`) || tried.some(attempt => attempt.exit === id) || country && avoid?.includes(country) || this.ports.resting(url, id)) return undefined;
      // Some sites answer no exit of a country, so each that got nothing makes the next one from there less likely.
      const alike = country ? tried.filter(attempt => attempt.country === country).length : 0;
      return ((this.lost.get(id)?.size ?? 0) >= DEAD_AFTER ? LAST_CHOICE : 0) - alike + (country && prefer?.includes(country) ? PREFERRED : 0) + (country && country === before ? PREFERRED : 0) + this.ports.welcome(site, country);
    };
  }

  private async one(asked: Target, visitor: Visitor): Promise<Collected> {
    const { limits, ports } = this, tried: Attempt[] = [], suspects: Attempt[] = [];
    let target = asked;
    const answer = (finding: Omit<Finding, 'kind'> & { kind: Kind }): Collected => ({ ...finding, target, at: new Date().toISOString(), tried, ...(visitor.exit()?.country ? { country: visitor.exit()!.country } : {}) });
    let last: Finding | undefined, leave = false, none: string = RESTING, spare: Collected | undefined, more = FOR_A_BETTER;
    if (this.shut(target.site)) return answer({ kind: 'shut', rows: [], why: this.missed.get(target.site)!.at(-1) });
    while (tried.length < limits.tries) {
      limits.signal.throwIfAborted();
      const left = limits.deadline - Date.now();
      if (left < 5000) return spare ?? answer(last ?? { kind: 'late', rows: [] });
      const url = this.firstAddress(target);
      // One pack that knows no way costs its own page, not the run.
      if (!url) return answer({ kind: 'unread', rows: [], why: NO_WAY });
      const ready = await visitor.settle(this.worth(target, url, tried), leave, ports.packOf(target.pack)?.sitePack.access?.language);
      if (ready !== true) { none = ready; break; }
      const exit = visitor.exit();
      let found: Finding;
      try { [found, target] = await this.look(target, visitor, Math.min(limits.pageMs ?? this.budget(target), limits.deadline - Date.now()), exit && tried.length + 1 < limits.tries ? ANSWER_MS : undefined); }
      catch (error) {
        const code = codeOf(error);
        if (code === 'SITE_PACED') {
          // The site has had its visits through this exit. Nothing was opened, so this was no try.
          if (!exit) break;
          this.worn.add(`${target.site} ${exit.id}`);
          leave = true;
          continue;
        }
        if (limits.signal.aborted || ENDS_THE_RUN.has(code ?? '') || ENDS_THE_LANE.has(code ?? '')) throw error;
        if (FULL.has(code ?? '')) {
          ports.lanes.full();
          if (this.at.size > 1) throw new GivesWay();
          await abortableSleep(Math.min(waitOf(error), Math.max(0, limits.deadline - Date.now())), limits.signal);
          leave = false;
          continue;
        }
        // The browser or the computer, and neither the site nor the exit: once more with a new browser, after the time it asks for.
        tried.push({ kind: 'unreachable', why: messageOf(error) });
        last = { kind: 'unreachable', rows: [], why: messageOf(error) };
        await visitor.renew();
        await abortableSleep(Math.min(waitOf(error), Math.max(0, limits.deadline - Date.now())), limits.signal);
        leave = false;
        continue;
      }
      const attempt: Attempt = { kind: found.kind, ...(found.why ? { why: found.why } : {}), ...(exit ? { exit: exit.id, ...(exit.country ? { country: exit.country } : {}) } : {}) };
      tried.push(attempt);
      ports.onAnswer(target, attempt, found);
      if (this.limits.stopAtGate && (found.kind === 'refused' || found.kind === 'sign-in')) return answer(found);
      last = found;
      if (found.kind === 'read') {
        this.welcomed(target.site, url, exit?.id, visitor.name, suspects);
        if (!exit || ports.suits(target, found.rows)) return answer(found);
        spare ??= answer(found);
      } else if (this.taken(target.site, exit?.id, found.kind, tried)) return spare ?? answer(found);
      else if (exit) this.away(target.site, found.url ?? url, exit.id, visitor.name, attempt, suspects);
      if (spare && !more--) break;
      leave = true;
    }
    if (spare) return spare;
    // Nobody is left to ask, or enough were: what most of them met is what is said of it.
    const met = mostly(tried);
    return answer(met && last ? { ...last, rows: [], kind: met.kind, why: met.why } : { kind: none === NO_EXIT ? 'no-exit' : 'refused', rows: [], why: none });
  }

  private budget(target: Target): number {
    const pack = this.ports.packOf(target.pack);
    return pack && !target.short ? Math.max(PAGE_MS, ...waysTo(pack, target).map(route => route.pageMs ?? 0)) : PAGE_MS;
  }

  private firstAddress(target: Target): string | undefined {
    if (target.short) return target.url!;
    const pack = this.ports.packOf(target.pack), [route] = pack ? waysTo(pack, target) : [];
    return route && addressOf(route.open, target.inputs);
  }

  /** What is there, and the target itself once a short link has said what it is. */
  private async look(target: Target, visitor: Visitor, timeoutMs: number, answerMs?: number): Promise<[Finding, Target]> {
    const page = await visitor.page();
    const paced: CollectPage = { look: async ask => { await this.ports.enter(ask.url, visitor); return await page.look({ ...ask, signal: this.limits.signal, pages: this.limits.pages, timeoutMs: Math.min(ask.timeoutMs, this.limits.deadline - Date.now()), answerMs }); }, screenshot: () => page.screenshot() };
    const led = target.short ? await this.led(target, paced, timeoutMs) : target;
    if ('kind' in led) return [led, target];
    return [await readTarget(paced, this.ports.packOf(led.pack)!, led, timeoutMs), led];
  }

  /** What a short link leads to. */
  private async led(target: Target, page: CollectPage, timeoutMs: number): Promise<Target | Finding> {
    const seen = await page.look({ url: target.url!, places: [], refusals: [], timeoutMs: Math.min(20_000, timeoutMs), enough: ({ url }) => !this.ports.linkTarget(url)?.short });
    if (seen.unreachable) return { kind: 'unreachable', rows: [], why: seen.unreachable };
    if (seen.challenge) return { kind: 'refused', rows: [], why: 'challenge' };
    const led = this.ports.linkTarget(seen.url);
    return led && !led.short ? { ...led, url: target.url } : { kind: 'gone', rows: [], why: `the short link leads to ${new URL(seen.url).hostname}, which is nothing this can read`, url: seen.url };
  }

  /** Whether that is what the page is, or only what this visitor was shown. */
  private taken(site: string, exit: string | undefined, kind: FindingKind, tried: Attempt[]): boolean {
    if (AGREE[kind] === Infinity) return false;
    // A visitor the site lets in is the control: the page is to blame.
    return Boolean(exit && this.proven.get(site)?.has(exit)) || tried.filter(attempt => attempt.kind === kind).length >= AGREE[kind];
  }

  /** The site let this one in. So those it asked to sign in for the same page were refused, and need not come back soon. */
  private welcomed(site: string, url: string, exit: string | undefined, visitor: string, suspects: Attempt[]): void {
    if (exit) { this.proven.set(site, (this.proven.get(site) ?? new Set()).add(exit)); this.lost.delete(exit); }
    for (const { exit: other, kind } of suspects) if (other) this.ports.rest(url, other, visitor, kind === 'sign-in' ? 'login_wall' : kind);
  }

  private away(site: string, url: string, exit: string, visitor: string, attempt: Attempt, suspects: Attempt[]): void {
    if (attempt.kind === 'refused') this.ports.rest(url, exit, visitor, attempt.why ?? 'refused');
    if (attempt.kind === 'unreachable') this.lost.set(exit, (this.lost.get(exit) ?? new Set()).add(hostOf(url))); else this.lost.delete(exit);
    if (attempt.kind === 'sign-in') suspects.push(attempt);
    this.proven.get(site)?.delete(exit);
  }
}

/** What most of the visitors met, the latest of equals. */
function mostly(tried: Attempt[]): Attempt | undefined {
  const count = (kind: FindingKind) => tried.filter(attempt => attempt.kind === kind).length;
  return tried.reduce<Attempt | undefined>((best, attempt) => !best || count(attempt.kind) >= count(best.kind) ? attempt : best, undefined);
}

