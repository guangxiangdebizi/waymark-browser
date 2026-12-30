import type { Page } from 'playwright-core';
import { currentActor, SYSTEM_ACTOR } from '../../audit/Actor.js';
import { redactUrl, type AuditLog } from '../../audit/AuditLog.js';
import type { SiteVisit } from '../../core/plaza/sitePack.js';
import { WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE } from '../../profiles.js';

/** What a site pack says about coming to its site (`sitePack.visit`, docs/plaza.md), with the name people call it. */
export interface VisitRule extends SiteVisit { pack: string; name: string }

let rules: Array<VisitRule & { is: RegExp; asks: RegExp[] }> = [];
/** The plaza calls this with the packs in force, at the start and whenever they change. */
export function useVisitRules(next: VisitRule[]): void {
  rules = next.map(rule => ({ ...rule, is: new RegExp(rule.at, 'iu'), asks: (rule.signIn ?? []).map(source => new RegExp(source, 'iu')) }));
}

const bare = (url: string) => /^https?:\/\//i.test(url) ? url.replace(/^https?:\/\//i, '') : undefined;
const ruleFor = (url: string) => { const address = bare(url); return address === undefined ? undefined : rules.find(rule => rule.is.test(address)); };
/** The rule of the site whose own sign-in page this is. */
export const signInOf = (url: string): VisitRule | undefined => { const address = bare(url); return address === undefined ? undefined : rules.find(rule => rule.asks.some(asks => asks.test(address))); };

interface VisitState {
  readonly audit: AuditLog;
  readonly pages: ReadonlyMap<number, Page>;
  readonly pageProfiles: ReadonlyMap<number, string>;
  /** Tabs of the last run that have not loaded yet. */
  readonly lazyTabs: ReadonlyMap<number, unknown>;
}
interface SignedOut { from: string; at: number; afterMs: number }
/** Tasks that were told something, before the oldest are forgotten. */
const TOLD = 500;

/**
 * Some sites have rules of their own about being visited, and breaking them costs the sign-in: one signs an account out
 * when a second page of it connects, and its page then lands on the sign-in, which reads like a block. Which site
 * has which rule is data of its pack. Here one page is kept to, and what happened is said as it is.
 */
export class SiteVisits {
  private readonly opening = new Map<symbol, { pack: string; profile: string; id?: number }>();
  private readonly here = new WeakMap<Page, { url: string; since: number }>();
  private readonly signedOut = new Map<number, SignedOut>();
  private readonly told = new Set<string>();

  constructor(private readonly s: VisitState) {}

  /** Follows where the tab goes, to notice the moment at which the site ends a sign-in. */
  attach(id: number, page: Page): void {
    this.here.set(page, { url: page.url(), since: Date.now() });
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const before = this.here.get(page)!, url = page.url(), now = Date.now();
      this.here.set(page, { url, since: now });
      const asks = signInOf(url);
      if (!asks) { this.signedOut.delete(id); return; }
      if (signInOf(before.url) || ruleFor(before.url)?.pack !== asks.pack) return;
      const out = { from: redactUrl(before.url), at: now, afterMs: now - before.since };
      this.signedOut.set(id, out);
      const others = this.pagesOf(asks.pack, id).map(([other]) => other);
      try { this.s.audit.record({ actor: SYSTEM_ACTOR, pageId: id, action: 'site.signed_out', status: 'warning', before: { url: out.from, title: '' }, after: { url: redactUrl(url), title: '' }, detail: { pack: asks.pack, afterMs: out.afterMs, ...(others.length ? { otherPages: others } : {}) } }); } catch { /* bookkeeping */ }
    });
  }

  forget(id: number): void { this.signedOut.delete(id); }

  private pagesOf(pack: string, except?: number): Array<[number, Page]> {
    return [...this.s.pages].filter(([id, page]) => id !== except && !page.isClosed() && !this.s.lazyTabs.has(id) && ruleFor(page.url())?.pack === pack);
  }

  /** Refused where the site allows one page and there is one, or one is just being opened. */
  check(url: string, profile = DEFAULT_PROFILE, id?: number): void {
    const rule = ruleFor(url);
    if (!rule?.onePage) return;
    const [there] = this.pagesOf(rule.pack, id).find(([other]) => (this.s.pageProfiles.get(other) ?? DEFAULT_PROFILE) === profile)
      ?? [[...this.opening.values()].find(other => other.pack === rule.pack && other.profile === profile && other.id !== id)?.id];
    if (there === undefined) return;
    throw new WaymarkError('SITE_ONE_PAGE', `${rule.name} is already open in tab ${there}, and only one page of it may be open for an account. ${rule.onePage} Nothing was opened. Go on in that tab: navigate {"page": ${there}, "url": "..."}. If it belongs to somebody else's work, ask the person first; do not close it and do not open the site in another browser.`, { page: there, pack: rule.pack });
  }

  /** Holds the place of a page that is on its way, until it is there. */
  enter(url: string, profile: string, id: number | undefined): () => void {
    this.check(url, profile, id);
    const rule = ruleFor(url), key = Symbol();
    if (!rule?.onePage) return () => undefined;
    this.opening.set(key, { pack: rule.pack, profile, id });
    return () => { this.opening.delete(key); };
  }

  /** A task has this tab in front of it: what it has to know about the site is said once, and a sign-in page each time it comes up. */
  saw(id: number): void {
    const actor = currentActor(), url = this.s.pages.get(id)?.url();
    if (!actor?.taskId || !actor.warnings || !url) return;
    const rule = ruleFor(url), asks = signInOf(url), warnings = actor.warnings;
    const once = (what: string, text: string) => {
      const key = `${actor.taskId}\0${what}`;
      if (this.told.has(key)) return;
      if (this.told.size >= TOLD) this.told.delete(this.told.values().next().value!);
      this.told.add(key);
      warnings.push(text);
    };
    if (rule?.note) once(`note ${rule.pack}`, rule.note);
    if (!asks) return;
    const out = this.signedOut.get(id);
    once(`sign-in ${id} ${out?.at ?? ''}`, `${asks.name} asks for a sign-in in tab ${id}.${out ? ` It ended the sign-in ${Math.max(1, Math.round(out.afterMs / 1000))} s after ${out.from} had opened.` : ''} `
      + `This is its ordinary sign-in page. It is no check of the browser, and it does not show that automation was noticed: do not report that. You cannot sign in for the person. Ask them with request_human_help {"kind": "login", "page": ${id}, "reason": "..."}, leave the tab alone meanwhile, and go on in this same tab afterwards.`);
  }
}
