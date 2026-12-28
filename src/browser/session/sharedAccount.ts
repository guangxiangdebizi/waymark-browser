import type { Frame, Page, Request } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { redactUrl, type AuditLog } from '../../audit/AuditLog.js';
import { addressOf, bearsOn, HOLD_MS, SharedWork, type Account, type Change, type Claim, type Work } from '../../core/sharedWork.js';
import type { ActionSafetyAssessment, ResolvedTargetFacts } from '../../core/safetyTypes.js';
import type { TabOwnership, TaskStorePort } from '../../core/taskPorts.js';
import { activeTask } from '../../core/taskPorts.js';
import { usage, WaymarkError } from '../../errors.js';
import { openForms, readWork } from '../perception/formWork.js';
import type { ActOn } from './actTypes.js';

interface AccountState {
  readonly audit: AuditLog;
  readonly tasks?: TaskStorePort;
  readonly pages: ReadonlyMap<number, Page>;
  readonly tabOwnership: ReadonlyMap<number, TabOwnership>;
  readonly titles: ReadonlyMap<number, string>;
  /** When the document of a tab came from the site. */
  readonly loadedAt: WeakMap<Page, number>;
  readonly shards?: unknown;
  profileOf(pageId: number): Promise<string>;
}
/** An act that may touch what tasks share, from its check to its end. */
export interface SharedAct {
  /** Looks once more after a wait: for a person, for example. */
  recheck(): Promise<void>;
  /** The act ran, or did not. */
  end(ran: boolean): Promise<void>;
}
interface Asked { pageId: number; taskId: string; taskName: string; call: string; account: Account; address: string; what: string }

export interface ClaimView { id: string; object: string; covers: string[]; site: string; profile: string; task?: { id: string; name: string }; until: string }
export interface Hold extends ClaimView { kind: 'named' | 'form'; page?: number }
/** Without a task it is the person who holds it. */
const view = ({ id, object, covers, origin, profile, taskId, taskName }: Claim, until: number): ClaimView => ({ id, object, covers, site: origin, profile, ...(taskId ? { task: { id: taskId, name: taskName } } : {}), until: new Date(until).toISOString() });

const WRITES = new Set(['fill', 'type', 'paste', 'select']), LOOKS = new Set(['hover', 'scroll', 'copy']);
/** Signs of a risk that do not say that anything is sent; the network shows whether it was. */
const NO_EFFECT = new Set(['struct:label_mismatch', 'struct:occluded', 'struct:sensitive_autocomplete', 'struct:modal_confirm']);
const TURN_MS = 10_000, NETWORK_MS = 10_000;
const at = (time: number) => new Date(time).toISOString().slice(11, 19) + ' UTC';
const ONE_JOB = 'If both are one job, give their connections the same job name (?job=NAME in the MCP address, the header X-Waymark-Job, or waymark --job NAME).';

/**
 * Tasks that use one account do not overwrite each other (#187). Asked for every act an AI makes; pages are only looked
 * into when another task works on the same site with the same profile. Reading asks nothing.
 */
export class SharedAccount {
  readonly work: SharedWork;
  constructor(private readonly s: AccountState, private readonly frameOf: (pageId: number, ref: string) => Frame | undefined) {
    this.work = new SharedWork(id => { const task = s.tasks?.get(id); return !task || activeTask(task); });
  }

  private nameOf(taskId: string): string { return this.s.tasks?.get(taskId)?.name ?? `task ${taskId}`; }

  private async placeOf(pageId: number): Promise<{ account: Account; address: string } | undefined> {
    const page = this.s.pages.get(pageId), here = page && addressOf(page.url());
    return here && { account: { profile: await this.s.profileOf(pageId), origin: here.origin }, address: here.address };
  }

  /** A task has this page in front of it. It hears here of what others changed in what it has read, once per change. */
  async saw(pageId: number): Promise<void> {
    const actor = currentActor(), page = this.s.pages.get(pageId);
    if (!actor?.taskId || !page) return;
    const place = await this.placeOf(pageId);
    if (!place) return;
    const { taskId } = actor, call = actor.call ?? '';
    this.work.saw(taskId, place.account, place.address, this.s.loadedAt.get(page) ?? Date.now());
    for (const change of this.work.changesFor(taskId, place.account)) {
      if (change.weak || change.shape === 'new' || change.shape === 'item' || this.work.knows(taskId, change.id, '')) continue;
      const read = change.session ? 0 : [change.address, ...change.sent].map(address => this.work.readAt(taskId, place.account, address)).find(time => time !== undefined && time < change.at);
      if (read === undefined) continue;
      this.work.hear(taskId, change.id, call);
      actor.warnings?.push(`${this.told(change)}, after you had read it.`);
    }
  }

  private told(change: Change): string { return `Task "${change.taskName}" did this at ${at(change.at)}: ${change.what} on ${change.origin}${change.address}`; }

  /**
   * Before an act: refused when another task holds what it would change, or changed what it rests on since the page was
   * loaded. An act with an effect then has its turn on that thing until `end`.
   */
  async begin(page: Page, input: ActOn, assessment: ActionSafetyAssessment, facts: ResolvedTargetFacts | undefined): Promise<SharedAct | undefined> {
    const actor = currentActor();
    if (!actor?.taskId || actor.source === 'local-ui' || actor.source === 'system' || LOOKS.has(input.kind)) return undefined;
    const place = await this.placeOf(input.page);
    if (!place) return undefined;
    const effect = assessment.signals.some(signal => /^(?:struct|floor|session):/.test(signal) && !NO_EFFECT.has(signal));
    const asked: Asked = { pageId: input.page, taskId: actor.taskId, taskName: this.nameOf(actor.taskId), call: actor.call ?? '', ...place, what: assessment.summary };
    const work = effect || WRITES.has(input.kind) || this.work.others(actor.taskId, place.account).length ? await readWork(page, input, WRITES.has(input.kind), ref => this.frameOf(input.page, ref)) : undefined;
    const signals = new Set(assessment.signals), look = () => this.look(page, asked, input.kind, work, effect, signals, facts);
    if (!work || !effect) { await look(); return this.follow(page, asked, work, false); }
    const { profile, origin } = place.account;
    const turn = await this.work.turn([profile, origin, place.address, work.shape, work.form, work.shape === 'object' ? '' : work.now].join('\n'), asked, TURN_MS);
    if (typeof turn !== 'function') throw this.claimed(asked, `Task "${turn.taskName}" is doing the same at this moment (${turn.what})`, { kind: 'act' });
    try { await look(); } catch (error) { turn(); throw error; }
    const act = await this.follow(page, asked, work, true);
    return { recheck: look, end: async ran => { try { await act?.end(ran); } finally { turn(); } } };
  }

  private async look(page: Page, asked: Asked, kind: string, work: Work | undefined, effect: boolean, signals: ReadonlySet<string>, facts?: ResolvedTargetFacts): Promise<void> {
    const { account, address, taskId, call } = asked;
    const sendsTo = facts?.formAction && URL.canParse(facts.formAction, page.url()) && addressOf(new URL(facts.formAction, page.url()).href)?.address;
    const claim = this.work.inTheWay(taskId, account, [address, ...(sendsTo ? [sendsTo] : [])]);
    if (claim) throw this.claimed(asked, `${claim.taskId ? `Task "${claim.taskName}"` : 'The user'} holds "${claim.object}" until ${at(this.work.until(claim))}`, { kind: 'named', object: claim.object, claimId: claim.id });
    if (!work) return;
    if (effect || kind !== 'click') await this.refuseHeldForm(asked, work, kind);
    if (!effect) return;
    if (signals.has('session:end')) {
      const [other] = this.work.others(taskId, account);
      if (other) throw this.claimed(asked, `Task "${this.nameOf(other)}" is working on ${account.origin} with this sign-in, and signing out would end it there too`, { kind: 'session', holder: other });
    }
    const loadedAt = this.s.loadedAt.get(page) ?? Date.now(), sensitive = signals.has('struct:sensitive_form_submit') || signals.has('struct:payment_host');
    for (const change of this.work.changesFor(taskId, account).reverse()) {
      const bears = bearsOn(change, { ...work, address, loadedAt, sensitive }, where => where === address ? loadedAt : this.work.readAt(taskId, account, where));
      if (!bears || bears === 'tell' && this.work.knows(taskId, change.id, call)) continue;
      this.work.hear(taskId, change.id, call);
      const next = bears === 'tell' ? 'Check whether that matters for what you are about to do. If it does not, make the same call again.'
        : change.address === address || change.session ? `Load page ${asked.pageId} again (navigate with action "reload"), look at it and decide again; input in it that was not sent is lost then, so read it first.`
          : `Open ${change.origin}${change.address} again, in this tab or another, look at it and decide again.`;
      this.refusal(asked, 'changed', change.taskId);
      throw new WaymarkError('CHANGED_BY_OTHER_TASK', `${this.told(change)}. What you see is older than that. Nothing was sent. ${next} ${ONE_JOB}`, { page: asked.pageId, by: change.taskName, taskId: change.taskId, what: change.what, address: change.address, at: new Date(change.at).toISOString(), reload: bears === 'stale' });
    }
  }

  /** The same form, open in another tab with input that was not sent. */
  private async refuseHeldForm(asked: Asked, work: Work, kind: string): Promise<void> {
    if (work.shape !== 'object') return;
    const tabs = await this.tabsAt(asked);
    const checked = await Promise.all(tabs.map(async tab => {
      const page = this.s.pages.get(tab.id);
      return { ...tab, page, forms: page ? await openForms(page) : [] };
    }));
    for (const { id, holder, page, forms } of checked) {
      if (!page || page !== this.s.pages.get(id) || page.isClosed()) continue;
      const open = forms.filter(other => other.shape === 'object' && other.form === work.form);
      if (!open.length) continue;
      const who = holder ? `Task "${this.nameOf(holder)}"` : 'The user';
      if (holder && open.some(other => other.came === work.came)) throw this.claimed(asked, `${who} has input in the same form that is not saved yet (tab ${id})`, { kind: 'form', holder, tab: id });
      const warning = `${who} has input in the same form in tab ${id} that is not saved yet.`, actor = currentActor();
      if (WRITES.has(kind) && !actor?.warnings?.includes(warning)) actor?.warnings?.push(warning);
    }
  }

  /** Other tabs with this address in this account, and the task that holds each; none for a tab of the person. */
  private async tabsAt({ pageId, taskId, account, address }: Asked): Promise<{ id: number; holder?: string }[]> {
    const found: { id: number; holder?: string }[] = [];
    for (const [id, page] of this.s.pages) {
      const here = id === pageId ? undefined : addressOf(page.url()), holder = this.s.tabOwnership.get(id)?.taskId;
      if (!here || here.origin !== account.origin || here.address !== address || holder === taskId || holder && !this.work.active(holder)) continue;
      if (await this.s.profileOf(id) === account.profile) found.push({ id, holder });
    }
    return found;
  }

  private refusal(asked: Asked, reason: string, other?: string): void {
    this.s.audit.record({ pageId: asked.pageId, action: 'tasks.conflict', status: 'warning', detail: { reason, otherTaskId: other, what: asked.what, url: redactUrl(asked.account.origin + asked.address), sent: false } });
  }
  private claimed(asked: Asked, why: string, data: Record<string, unknown>): WaymarkError {
    this.refusal(asked, `claimed:${String(data.kind)}`, data.holder as string | undefined);
    return new WaymarkError('CLAIMED_BY_OTHER_TASK', `${why}. Nothing was sent. Go on with something else and try again later; what a task holds is free when it has saved or ended, at the latest ${HOLD_MS / 60_000} minutes after its last call. ${ONE_JOB}`, { page: asked.pageId, ...data });
  }

  /** Notes what the act changed, for the tasks that have read it. The network is watched where there are any. */
  private async follow(page: Page, asked: Asked, work: Work | undefined, effect: boolean): Promise<SharedAct | undefined> {
    const { account, taskId, taskName, address, what } = asked;
    if (!this.work.others(taskId, account).length) return effect ? { recheck: async () => undefined, end: async ran => { if (ran) this.work.changed({ ...account, ...work!, taskId, taskName, address, what, sent: [], at: Date.now() }); } } : undefined;
    const sent: Request[] = [], hear = (request: Request) => { if (request.method() !== 'GET' && request.method() !== 'HEAD' && request.resourceType() !== 'ping' && addressOf(request.url())?.origin === account.origin) sent.push(request); };
    const signIns = async () => (await page.context().cookies(account.origin).catch(() => [])).filter(cookie => cookie.httpOnly).map(cookie => cookie.name).sort().join();
    const before = await signIns();
    page.on('request', hear);
    return {
      recheck: async () => undefined,
      end: async ran => {
        page.off('request', hear);
        if (!ran && !sent.length) return;
        const session = before !== await signIns();
        if (!effect && !sent.length && !session) return;
        const change = this.work.changed({ ...account, ...(work ?? { shape: 'page', form: '', came: '', now: '' }), taskId, taskName, address, what, at: Date.now(), weak: !session && !(effect && sent.length), session,
          sent: [...new Set(sent.map(request => addressOf(request.url())!.address))] });
        // What another task loads while the site is still at work on it is older than the change too.
        const pending = sent.filter(request => !request.timing().responseEnd || request.timing().responseEnd < 0).map(request => request.response().catch(() => null));
        if (pending.length) void Promise.race([Promise.all(pending), new Promise(resolve => setTimeout(resolve, NETWORK_MS).unref?.())]).then(() => { change.at = Date.now(); });
      }
    };
  }

  /** A task names what it is about to work on. Without `covers` it is the page it is on. */
  async claim(pageId: number, given: { object?: string; covers?: string[] }): Promise<ClaimView> {
    await this.saw(pageId);
    const actor = currentActor(), object = given.object?.replace(/\s+/g, ' ').trim().slice(0, 120), place = await this.placeOf(pageId);
    if (!object) throw usage('claim needs object, the name of what you are about to work on.', { action: 'claim', page: 1, object: 'draft 123' });
    if (!actor?.taskId) throw new WaymarkError('USAGE', 'Only a task can claim something; this connection has none.');
    if (this.s.shards) throw new WaymarkError('UNSUPPORTED', 'Claims by name need all tabs in one process, and this instance spreads them over engine shards (browser.engine.shards). Unsaved forms, double submits and sign-outs are still looked after.');
    if (!place) throw new WaymarkError('USAGE', 'Open the page of the site first: a claim is about an object of a site.', { page: pageId });
    const covers = (given.covers?.length ? given.covers : [place.address.split(/[?#]/)[0]]).slice(0, 20).map(path => String(path).slice(0, 300));
    const { claim, held } = this.work.claim({ ...place.account, object, covers, taskId: actor.taskId, taskName: this.nameOf(actor.taskId) });
    const until = new Date(this.work.until(claim)).toISOString();
    if (!held) throw new WaymarkError('CLAIMED_BY_OTHER_TASK', `${claim.taskId ? `Task "${claim.taskName}"` : 'The user'} holds "${claim.object}" until ${until}. ${ONE_JOB}`, { kind: 'named', object: claim.object, claimId: claim.id, until });
    this.s.audit.record({ pageId, action: 'tasks.claim', status: 'success', detail: { object, covers } });
    return view(claim, this.work.until(claim));
  }

  /** What is claimed on the sites the calling task works on, for its list of tabs. */
  claimsFor(taskId: string | undefined): { claims?: ClaimView[] } {
    const claims = this.work.listClaims().filter(claim => !taskId || claim.taskId === taskId || this.work.others(claim.taskId ?? '', claim).includes(taskId));
    return claims.length ? { claims: claims.map(claim => view(claim, this.work.until(claim))) } : {};
  }

  /** Everything tasks hold, for the person: what was claimed by name, and forms with input that is not saved. */
  async holds(): Promise<Hold[]> {
    const named: Hold[] = this.work.listClaims().map(claim => ({ ...view(claim, this.work.until(claim)), kind: 'named' as const }));
    const tabs = await Promise.all([...this.s.tabOwnership].map(async ([id, { taskId }]): Promise<Hold | undefined> => {
      const page = this.s.pages.get(id), place = taskId && this.work.active(taskId) && page ? await this.placeOf(id) : undefined;
      if (!place || !(await openForms(page!)).some(form => form.shape === 'object')) return undefined;
      return { id: `tab-${id}`, kind: 'form', object: this.s.titles.get(id) || place.address, covers: [place.address], site: place.account.origin, profile: place.account.profile, page: id, task: { id: taskId!, name: this.nameOf(taskId!) }, until: new Date(this.work.activeUntil(taskId!)).toISOString() };
    }));
    return [...named, ...tabs.filter((tab): tab is Hold => Boolean(tab))];
  }

  /** Gives up what the calling task claimed: one object, or all. */
  release(object?: string): string[] {
    const taskId = currentActor()?.taskId;
    const mine = this.work.listClaims().filter(claim => taskId && claim.taskId === taskId && (!object || claim.object.toLowerCase() === object.trim().toLowerCase()));
    for (const claim of mine) this.work.release(claim.id);
    return mine.map(claim => claim.object);
  }
}
