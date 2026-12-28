import { randomUUID } from 'node:crypto';
import { throwIfUserAborted } from './abortRegistry.js';
import { callSignal } from './callSignal.js';

/**
 * What tasks that work with one account have to know of each other (#187): who holds what, who changed what, and who
 * has read it. It holds no lock on reading, and two tasks on different things never meet here.
 *
 * "Account" is a profile on a site, because that is what tabs share: the cookies, and so the drafts, the basket and the
 * session behind them.
 */

/** What an act is about, read from the page before the act. */
export interface Work {
  /**
   * `new`: a form that came empty, so what is written in it is a thing of its own. `object`: a form that came with
   * content, so it changes something that exists. `item`: a control in one entry of a list. `page`: anything else.
   */
  shape: 'new' | 'object' | 'item' | 'page';
  /** Which form it is, for two tabs of the same address. */
  form: string;
  /** What the form or the entry said when it came from the site. */
  came: string;
  /** What it says now. */
  now: string;
}
export interface Account { profile: string; origin: string }
export interface Change extends Account, Work {
  id: string;
  taskId: string;
  taskName: string;
  /** What the task did, in words: `click "Save"`. */
  what: string;
  address: string;
  /** Other addresses the act sent something to. */
  sent: string[];
  at: number;
  /** Only the network says that something was sent; the control itself did not look like it. */
  weak?: boolean;
  /** The act signed the account in or out. */
  session?: boolean;
}
export interface Claim extends Account {
  id: string;
  object: string;
  /** Paths of the site it is about; `*` stands for anything. */
  covers: string[];
  /** Absent when a person holds it. */
  taskId?: string;
  taskName: string;
  since: number;
}

/** A task that makes no call for this long counts as gone: what it held is free again, crashed or not. */
export const HOLD_MS = 10 * 60_000;
/** What a person took over stays theirs for this long, unless they give it back. */
export const PERSON_HOLD_MS = 60 * 60_000;
const KEPT_CHANGES = 400, CHANGE_MS = 60 * 60_000;

const sameAccount = (a: Account, b: Account): boolean => a.profile === b.profile && a.origin === b.origin;
/** Without the hash, unless it is a route. */
export function addressOf(url: string): { origin: string; address: string } | undefined {
  try {
    const { origin, pathname, search, hash, protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? { origin, address: pathname + search + (/^#[!/]/.test(hash) ? hash : '') } : undefined;
  } catch { return undefined; }
}
const covered = (pattern: string, address: string): boolean => {
  const path = address.split(/[?#]/)[0];
  return new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(pattern.includes('?') ? address : path);
};

/**
 * How a change by another task bears on an act that is about to have an effect. `stale`: the act rests on what is no
 * longer true, and the page has to come from the site again. `tell`: it may; the task hears of it once and decides.
 */
export function bearsOn(change: Change, mine: Work & { address: string; loadedAt: number; sensitive: boolean }, readAt: (address: string) => number | undefined): 'stale' | 'tell' | undefined {
  const older = mine.loadedAt < change.at;
  const verdict = ((): 'stale' | 'tell' | undefined => {
    if (change.session) return older ? 'stale' : undefined;
    if (change.address === mine.address) {
      if (!older) return undefined;
      if (change.shape === 'item' && mine.shape === 'item') return change.now === mine.now ? 'stale' : undefined;
      if (change.shape === 'new' || mine.shape === 'new') {
        if (change.shape === 'new' && mine.shape === 'new') return change.form === mine.form && change.now === mine.now ? 'stale' : mine.sensitive ? 'tell' : undefined;
        return mine.sensitive ? 'tell' : undefined;
      }
      // One address can show one thing after another, as script pages do: only what came the same is surely the same.
      if (change.shape === 'object' && mine.shape === 'object') return change.form !== mine.form ? undefined : change.came === mine.came ? 'stale' : 'tell';
      return change.shape === 'item' || mine.shape === 'item' && change.shape === 'object' ? 'tell' : 'stale';
    }
    // Elsewhere on the site: it matters when this task read it there, and builds on something rather than making a new thing.
    if (change.shape === 'new' || mine.shape === 'new' && !mine.sensitive || mine.shape === 'item') return undefined;
    const outdated = [change.address, ...change.sent].some(address => { const at = readAt(address); return at !== undefined && at < change.at; });
    return outdated ? change.shape === 'item' ? 'tell' : 'stale' : undefined;
  })();
  return verdict === 'stale' && change.weak ? 'tell' : verdict;
}

export class SharedWork {
  private readonly claims = new Map<string, Claim>();
  private changes: Change[] = [];
  /** Per task: when the newest version of an address it has in front of it was loaded. */
  private readonly read = new Map<string, Map<string, { account: Account; address: string; at: number }>>();
  private readonly lastCall = new Map<string, number>();
  /** Per task: the changes it has heard of, and in which call. */
  private readonly heard = new Map<string, Map<string, string>>();
  private readonly running = new Map<string, { taskId: string; taskName: string; what: string; waiters: Set<() => void> }>();

  /** `alive`: whether a task still runs, as far as this process can tell. */
  constructor(private readonly alive: (taskId: string) => boolean = () => true, private readonly now: () => number = Date.now) {}

  active(taskId: string): boolean { return this.now() - (this.lastCall.get(taskId) ?? 0) < HOLD_MS && this.alive(taskId); }

  activeUntil(taskId: string): number { return (this.lastCall.get(taskId) ?? 0) + HOLD_MS; }

  /** A task made a call on a page that was loaded at `at`. */
  saw(taskId: string, account: Account, address: string, at: number): void {
    this.lastCall.set(taskId, this.now());
    const seen = this.read.get(taskId) ?? new Map();
    this.read.set(taskId, seen);
    const key = `${account.profile} ${account.origin}${address}`, before = seen.get(key);
    seen.delete(key);
    seen.set(key, { account, address, at: Math.max(at, before?.at ?? 0) });
    if (seen.size > 200) seen.delete(seen.keys().next().value!);
  }
  readAt(taskId: string, account: Account, address: string): number | undefined { return this.read.get(taskId)?.get(`${account.profile} ${account.origin}${address}`)?.at; }

  /** Other running tasks that have a page of this account in use. */
  others(taskId: string, account: Account): string[] {
    return [...this.read].filter(([id, seen]) => id !== taskId && this.active(id) && [...seen.values()].some(entry => sameAccount(entry.account, account))).map(([id]) => id);
  }

  changed(change: Omit<Change, 'id'>): Change {
    const entry = { ...change, id: randomUUID().slice(0, 8) };
    this.changes = [...this.changes.filter(item => this.now() - item.at < CHANGE_MS), entry].slice(-KEPT_CHANGES);
    return entry;
  }
  changesFor(taskId: string, account: Account): Change[] { return this.changes.filter(change => change.taskId !== taskId && sameAccount(change, account)); }

  hear(taskId: string, changeId: string, call: string): void {
    const heard = this.heard.get(taskId) ?? new Map();
    this.heard.set(taskId, heard);
    if (!heard.has(changeId)) heard.set(changeId, call);
  }
  /** Whether the task has been told in a call before this one; what is told in this one it cannot have thought about. */
  knows(taskId: string, changeId: string, call: string): boolean { const told = this.heard.get(taskId)?.get(changeId); return told !== undefined && told !== call; }

  /** One act with an effect on one thing at a time: the next one on the same thing waits and then looks at what became of it. */
  async turn(key: string, holder: { taskId: string; taskName: string; what: string }, limitMs: number): Promise<(() => void) | { taskName: string; what: string }> {
    const signal = callSignal();
    for (const until = this.now() + limitMs; ;) {
      // A caller may have left just as the previous holder finished. Never grant it an unattended turn.
      throwIfUserAborted(signal);
      const other = this.running.get(key);
      if (!other) break;
      if (this.now() >= until) return other;
      await new Promise<void>(resolve => {
        const wake = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', wake);
          other.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.max(1, until - this.now()));
        other.waiters.add(wake);
        signal?.addEventListener('abort', wake, { once: true });
      });
    }
    const entry = { ...holder, waiters: new Set<() => void>() };
    this.running.set(key, entry);
    return () => {
      if (this.running.get(key) !== entry) return;
      this.running.delete(key);
      for (const wake of entry.waiters) wake();
    };
  }

  private lapsed(claim: Claim): boolean {
    return this.now() >= this.until(claim) || claim.taskId !== undefined && !this.alive(claim.taskId);
  }
  /** A task keeps a claim as long as it makes calls. */
  until(claim: Claim): number { return claim.taskId ? Math.max(claim.since, this.lastCall.get(claim.taskId) ?? 0) + HOLD_MS : claim.since + PERSON_HOLD_MS; }

  listClaims(): Claim[] {
    for (const claim of [...this.claims.values()]) if (this.lapsed(claim)) this.claims.delete(claim.id);
    return [...this.claims.values()];
  }
  /** The claim made, or the one that is in its way. */
  claim(wanted: Omit<Claim, 'id' | 'since'>): { claim: Claim; held: boolean } {
    const same = this.listClaims().find(item => sameAccount(item, wanted) && item.object.toLowerCase() === wanted.object.toLowerCase());
    if (same && same.taskId !== wanted.taskId) return { claim: same, held: false };
    const claim = { ...wanted, id: same?.id ?? randomUUID().slice(0, 8), since: this.now() };
    this.claims.set(claim.id, claim);
    return { claim, held: true };
  }
  release(id: string): Claim | undefined { const claim = this.claims.get(id); this.claims.delete(id); return claim; }
  /** A person takes a claim over: every task finds it held, the one that had it too. */
  take(id: string, name: string): Claim | undefined {
    const claim = this.listClaims().find(item => item.id === id);
    if (!claim) return undefined;
    const mine: Claim = { ...claim, taskId: undefined, taskName: name, since: this.now() };
    this.claims.set(id, mine);
    return mine;
  }
  /** The claim of somebody else on one of these addresses. A task that claimed another object there has said that it is not the same. */
  inTheWay(taskId: string, account: Account, addresses: string[]): Claim | undefined {
    const here = this.listClaims().filter(claim => sameAccount(claim, account) && claim.covers.some(pattern => addresses.some(address => covered(pattern, address))));
    return here.some(claim => claim.taskId === taskId) ? here.find(claim => !claim.taskId) : here.find(claim => claim.taskId !== taskId);
  }

  /** The task is over. What it changed stays known. */
  forget(taskId: string): void {
    this.read.delete(taskId); this.lastCall.delete(taskId); this.heard.delete(taskId);
    for (const claim of [...this.claims.values()]) if (claim.taskId === taskId) this.claims.delete(claim.id);
  }
}
