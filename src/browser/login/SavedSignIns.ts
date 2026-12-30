import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { currentActor, SYSTEM_ACTOR, type Actor } from '../../audit/Actor.js';
import type { AuditLog } from '../../audit/AuditLog.js';
import { LoginPolicy, type LoginSettings } from '../../core/login/Policy.js';
import { LoginVault, maskAccount, type AccountInfo, type LoginSecret, type SavedAccount } from '../../core/login/Vault.js';
import { sealedStorage, type Cipher } from '../../core/login/vaultStorage.js';
import { LOGIN_VAULT } from '../../core/secrets/artifacts.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { SeenSecrets, seenSecrets } from '../../core/secrets/seenSecrets.js';
import type { TaskStorePort } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE, isAnonymousProfile, profileDataDir } from '../../profiles.js';
import type { JarCookie } from '../AuthProbe.js';
import { documentIdOf } from '../actions/documentIdentity.js';
import type { AppConfig } from '../../types.js';
import type { Captured, CapturedItem } from '../perception/captureScript.js';
import { evalInRefWorld } from '../perception/refWorld.js';
import { FIND_SIGN_IN_SOURCE, type SignInForm } from './form.js';
import { readSignInState, SignInWatch, type Attempt, type Sending, type SignInOutcome } from './SignInWatch.js';

export const LOGIN_POLICY = 'waymark-login-policy.json';

/** Passwords this process has typed or seen typed. No reply to an agent holds one, whatever a page does with it. */
export const typedPasswords = new SeenSecrets();
const HIDDEN = '[saved sign-in hidden]';

/** How the runtime types and clicks, with the pace of its person. */
export interface SignInHands {
  type(ref: string, text: string): Promise<void>;
  click(ref: string): Promise<void>;
  enter(): Promise<void>;
  /** Throws when the caller may not write to this tab any more. */
  guard(): void;
  /** Reads the page again, so that fields of the next step have refs. */
  look(): Promise<void>;
}

/** What this needs of the runtime. */
export interface SignInHost {
  readonly config: AppConfig;
  readonly audit: Pick<AuditLog, 'record'>;
  readonly pages: ReadonlyMap<number, Page>;
  readonly ids: Pick<WeakMap<Page, number>, 'get'>;
  readonly pageProfiles: ReadonlyMap<number, string>;
  readonly externalEngines: { has(page: Page): boolean };
  readonly tasks?: Pick<TaskStorePort, 'get'>;
  readonly driver?: unknown;
  readonly closing: boolean;
  keyOf(actor: Actor | undefined): string | undefined;
  profileOf(pageId: number): Promise<string>;
  jarFor(profile: string): Promise<{ cookies(url?: string): Promise<JarCookie[]> }>;
}

interface Offer { account: SavedAccount; ref: string; owner: string; origin: string }
interface Entry { user: string; secret: string; origin: string; documents: Set<string> }

/** After an attempt nobody could judge, the same tab is not signed in again by itself for this long. */
const REST_MS = 10 * 60_000;
const NEXT_STEP_MS = 12_000;
const NOT_PRESSED = new Set(['TARGET_DRIFT', 'TARGET_NOT_FOUND', 'STALE_REF']);
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref?.(); });
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };

/**
 * Saved sign-ins (#59, docs/protected-login.md). A sign-in that worked is kept, whoever typed it; when a task needs the
 * site again, an ordinary click on the button of its sign-in form types the account and the password and goes on. The
 * agent learns that there is a saved sign-in and how using it ended, never the values.
 */
export class SavedSignIns {
  readonly vault: LoginVault;
  readonly policy: LoginPolicy;
  private readonly watch: SignInWatch;
  private readonly offers = new WeakMap<Page, Offer>();
  /** What was typed into which documents of a tab. Such a document may still hold it, wherever its scripts put it. */
  private readonly entries = new WeakMap<Page, Entry>();
  /** Documents an agent's own script ran in: it could be listening there. */
  private readonly scripted = new Map<Page, { origin: string; document: string | undefined }>();
  private readonly entering = new Map<number, Promise<unknown>>();
  private readonly resting = new WeakMap<Page, number>();
  private ready?: Promise<void>;

  constructor(private readonly s: SignInHost, before?: Cipher) {
    const root = profileDataDir(s.config, DEFAULT_PROFILE);
    this.vault = new LoginVault(join(root, LOGIN_VAULT), sealedStorage(secretsOf(s.config), before));
    this.policy = new LoginPolicy(join(root, LOGIN_POLICY));
    this.watch = new SignInWatch({
      wanted: page => this.keeps(page),
      // The page's own browser: asking for a profile's cookies otherwise would start one that was just closed.
      cookies: async (page, origin) => !s.driver || s.externalEngines.has(page) ? await page.context().cookies(origin) : page.isClosed() && s.closing ? [] : await (await s.jarFor(await this.profileOf(page))).cookies(origin),
      worked: (page, attempt) => this.keep(page, attempt),
      heard: entry => { typedPasswords.note(entry.secret); seenSecrets.note(entry.secret, 4); }
    });
  }

  /** A file of an older release is taken over once, before the first question. */
  private adopted(): Promise<void> {
    return this.ready ??= this.vault.adopt().catch(() => { console.error('Waymark could not move the saved sign-ins to its secret store. They stay as they are.'); });
  }

  private profileOf(page: Page): Promise<string> { const id = this.s.ids.get(page); return id === undefined ? Promise.resolve(DEFAULT_PROFILE) : this.s.profileOf(id); }

  private keeps(page: Page): boolean {
    const { enabled, autoSave } = this.policy.settings(), id = this.s.ids.get(page), profile = id === undefined ? undefined : this.s.pageProfiles.get(id);
    return enabled && autoSave && !(profile && isAnonymousProfile(this.s.config, profile));
  }

  attach(page: Page): void { if (typeof page.context === 'function') this.watch.attach(page); }

  private async keep(page: Page, attempt: Attempt): Promise<void> {
    const profile = await this.profileOf(page);
    if (!this.keeps(page) || isAnonymousProfile(this.s.config, profile)) return;
    await this.adopted();
    const at = { profile, origin: attempt.origin };
    try {
      const { result } = await this.vault.save(at, attempt);
      if (result !== 'known') this.s.audit.record({ pageId: this.s.ids.get(page), action: 'signin.save', status: 'success', actor: SYSTEM_ACTOR, detail: { site: attempt.origin, account: maskAccount(attempt.user), profile, result } });
    } catch { this.s.audit.record({ action: 'signin.save', status: 'warning', actor: SYSTEM_ACTOR, detail: { site: attempt.origin, profile, reason: 'The secret store of this computer cannot keep it now.' } }); }
  }

  // ----- what an agent is shown -----

  /** Marks the button of a sign-in form whose account is known. Anything that goes wrong leaves an ordinary snapshot. */
  async annotate(pageId: number, page: Page, data: Captured): Promise<void> {
    if (this.entering.has(pageId)) return;
    this.offers.delete(page);
    const origin = originOf(page.url()), owner = this.s.keyOf(currentActor());
    if (!owner || !origin.startsWith('https:') || !this.policy.settings().enabled) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const mark = await Promise.race([this.look(pageId, page, origin, owner), new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 4000); })]);
      const item = mark && data.items.find(({ ref }) => ref === mark.ref);
      if (!item) return;
      item.state += mark.note;
      item.stored += mark.note;
      if (mark.offer) this.offers.set(page, mark.offer);
    } catch { /* Optional: a snapshot never depends on the key store. */ }
    finally { clearTimeout(timer); }
  }

  private async look(pageId: number, page: Page, origin: string, owner: string): Promise<{ ref: string; note: string; offer?: Offer } | undefined> {
    await this.adopted();
    const profile = await this.s.profileOf(pageId), where = { profile, origin };
    if (isAnonymousProfile(this.s.config, profile) || !await this.vault.has(where)) return undefined;
    const form = await this.find(page), ref = form && (form.submit ?? form.password ?? form.user);
    if (!form || !ref) return undefined;
    const account = await this.vault.usable(where, form.named || undefined);
    if (!account) return undefined;
    if ((this.resting.get(page) ?? 0) > Date.now()) return { ref, note: ' [saved sign-in was just used here and is not repeated; ask the person if the page still wants it]' };
    if (await this.isScripted(page, origin)) return { ref, note: ' [saved sign-in: reload the page first, because a page script ran here]' };
    return { ref, note: ' [saved sign-in: click to sign in]', offer: { account, ref, owner, origin } };
  }

  private async find(page: Page): Promise<SignInForm | undefined> { return await evalInRefWorld<SignInForm | null>(page, FIND_SIGN_IN_SOURCE, 2500).catch(() => null) ?? undefined; }

  offered(page: Page, ref?: string): boolean {
    const offer = this.offers.get(page);
    return Boolean(offer && (ref === undefined || offer.ref === ref));
  }

  /** What a person is asked before a use, when they chose to be asked. */
  question(page: Page, ref: string | undefined): { summary: string; origin: string; account: string } | undefined {
    const offer = ref === undefined ? undefined : this.offers.get(page);
    if (!offer || offer.ref !== ref || this.policy.settings().approval !== 'ask') return undefined;
    const account = maskAccount(offer.account.user);
    return { summary: `Sign in to ${new URL(offer.origin).host}${account ? ` as ${account}` : ''}`, origin: offer.origin, account };
  }

  // ----- using one -----

  /** Signs in, if this click is on the button of an offer. Undefined: it is an ordinary click. `asked`: the person had the question about it. */
  async use(pageId: number, page: Page, ref: string, hands: SignInHands, asked: boolean): Promise<SignInOutcome | undefined> {
    const offer = this.offers.get(page);
    if (!offer || offer.ref !== ref) return undefined;
    if (offer.owner !== this.s.keyOf(currentActor())) throw new WaymarkError('TARGET_DRIFT', 'This saved sign-in was offered to another task. Take a snapshot of your own.', { page: pageId, ref });
    this.offers.delete(page);
    // A click is judged before it goes out. Since then the page can have got this offer, or the person can have chosen to be asked.
    if (!asked && this.policy.settings().approval === 'ask') throw new WaymarkError('TARGET_DRIFT', 'The person is asked before a saved sign-in is used, and this one came up only after the click had been judged. Nothing was typed. Take a snapshot and click again.', { page: pageId, ref, reason: 'sign_in_unasked' });
    const work = this.enter(pageId, page, offer, hands), done = work.catch(() => undefined).finally(() => { if (this.entering.get(pageId) === done) this.entering.delete(pageId); });
    this.entering.set(pageId, done);
    return await work;
  }

  private changed = (pageId: number) => new WaymarkError('TARGET_DRIFT', 'The sign-in form changed before anything was typed. Take a snapshot and look again.', { page: pageId, reason: 'sign_in_changed' });

  private async enter(pageId: number, page: Page, { account, ref, origin }: Offer, hands: SignInHands): Promise<SignInOutcome> {
    const { profile } = account, by = this.taskName(), where = { profile, origin };
    const first = await this.find(page), same = first && await this.vault.usable(where, first.named || undefined);
    // Asked again now: the person may have paused it, and the page may be another one.
    if (!first || !same || (first.submit ?? first.password ?? first.user) !== ref || originOf(page.url()) !== origin || same.id !== account.id || !this.policy.settings().enabled) throw this.changed(pageId);
    if (await this.isScripted(page, origin)) throw this.changed(pageId);
    const before = await this.watch.look(page, origin);
    const entry = this.entries.get(page) ?? { user: '', secret: '', origin, documents: new Set<string>() };
    Object.assign(entry, { user: same.user, secret: same.secret, origin });
    this.entries.set(page, entry);
    typedPasswords.note(same.secret);
    seenSecrets.note(same.secret, 4);
    let outcome: SignInOutcome = 'unknown', sending: Sending | undefined, pressed = false, sent = false;
    try {
      for (let step = 0, form: SignInForm = first; ; step++) {
        entry.documents.add(form.document);
        if (form.user && form.named.trim().toLowerCase() !== same.user.toLowerCase() && same.user) { hands.guard(); await hands.type(form.user, same.user); }
        if (form.step === 'password') { hands.guard(); await hands.type(form.password!, same.secret); }
        hands.guard();
        // A page may have gone elsewhere while its fields were filled in.
        if (originOf(page.url()) !== origin) throw this.changed(pageId);
        const last = form.step === 'password';
        sending?.stop();
        sending = this.watch.sending(page);
        pressed = last;
        if (form.submit) await hands.click(form.submit); else await hands.enter();
        if (last) { sent = true; outcome = await this.watch.outcome(page, { ...same, origin, before: { ...before, document: form.document }, at: Date.now() }, () => false, false); break; }
        const next: SignInForm | undefined = step ? undefined : await this.nextStep(page, form, origin, hands);
        if (!next) { const state = await readSignInState(page); outcome = state?.asksCode ? 'needs_code' : state?.refuses ? 'refused' : 'unknown'; break; }
        form = next;
      }
      // A page that wants a box ticked first says so and sends nothing: that was no attempt, whatever words it uses.
      if ((outcome === 'unknown' || outcome === 'refused') && !sending.any && await this.stillAsks(page, entry)) { outcome = 'not_sent'; sent = false; }
      return outcome;
    } catch (error) {
      // Something lay over the button, or it was gone: it was not pressed. After any other error it may have been.
      if (pressed && !(error instanceof WaymarkError && NOT_PRESSED.has(error.code))) sent = true;
      // Whatever failed, its message must not quote what was typed.
      const said = error instanceof WaymarkError ? error : new WaymarkError('TARGET_DRIFT', `The saved sign-in could not be entered: ${this.scrubbed(entry, error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200)}`, { page: pageId, reason: 'sign_in_failed' });
      throw said;
    } finally {
      sending?.stop();
      if (outcome !== 'signed_in') await this.takeBack(page, hands).catch(() => undefined);
      // One attempt: what was refused stays out of use until a person signs in or says so, and an unclear end rests.
      if (sent && outcome === 'unknown') this.resting.set(page, Date.now() + REST_MS);
      if (outcome !== 'not_sent' && (sent || outcome === 'refused')) await this.vault.used(account.id, by, outcome).catch(() => undefined);
      this.s.audit.record({ pageId, action: 'signin.use', status: outcome === 'signed_in' ? 'success' : 'info', detail: { site: origin, account: maskAccount(account.user), profile, outcome, sent } });
    }
  }

  /** The form is where it was, in the document it was filled in. */
  private async stillAsks(page: Page, { documents }: Entry): Promise<boolean> {
    const state = await readSignInState(page);
    return Boolean(state && documents.has(state.document) && (state.asksPassword || (await this.find(page))?.step === 'account'));
  }

  private taskName(): string | undefined {
    const actor = currentActor(), task = actor?.taskId ? this.s.tasks?.get(actor.taskId) : undefined;
    return task?.name || actor?.agent;
  }

  /** The password step of a page that asked for the account first. */
  private async nextStep(page: Page, before: SignInForm, origin: string, hands: SignInHands): Promise<SignInForm | undefined> {
    for (const end = Date.now() + NEXT_STEP_MS; Date.now() < end;) {
      await pause(300);
      hands.guard();
      const url = page.url();
      if (originOf(url) !== origin) return undefined;
      const state = await readSignInState(page);
      if (!state) continue;
      if (state.asksCode || state.refuses) return undefined;
      if (!state.asksPassword) continue;
      await pause(250);
      await hands.look();
      const form = await this.find(page);
      if (form?.step === 'password' && form.password) return !form.named || form.named.trim().toLowerCase() === this.entries.get(page)!.user.toLowerCase() || form.user ? form : undefined;
      if (!before) return undefined;
    }
    return undefined;
  }

  /** The page still has the form: empties it with keys, so that the page's own state forgets the values too. */
  private async takeBack(page: Page, hands: SignInHands): Promise<void> {
    const refs = await evalInRefWorld<{ password?: string; user?: string } | null>(page, `(() => {
      const refs = globalThis[Symbol.for("waymark.refs")], all = Array.from(document.querySelectorAll('input'));
      const field = all.find(el => el.type === 'password' && el.value && el.getBoundingClientRect().width > 1);
      const user = field && all.filter(el => ['text', 'email', 'tel'].includes(el.type) && el.value && el.compareDocumentPosition(field) & 4).pop();
      return field && refs ? { password: refs.of.get(field), user: user && refs.of.get(user) } : null;
    })()`, 2000);
    if (refs?.password) await hands.type(refs.password, '');
    if (refs?.user) await hands.type(refs.user, '');
  }

  // ----- keeping the values in -----

  /** Others who look at a tab wait until a sign-in there has ended. */
  async settled(pageId: number): Promise<void> { await this.entering.get(pageId); }

  /** An agent's script is about to run in the page. It may not where a saved sign-in was typed: that document can still hold it. */
  async beforeScript(page: Page): Promise<void> {
    const origin = originOf(page.url());
    for (const other of this.s.pages.values()) {
      const entry = this.entries.get(other);
      if (!entry || other.isClosed() || entry.origin !== origin || other.context() !== page.context()) continue;
      const now = await documentIdOf(other);
      if (now === undefined || entry.documents.has(now)) {
        const here = other === page;
        throw new WaymarkError('ACTION_DENIED', `A saved sign-in was typed into ${here ? 'this page' : 'another tab of this site'}, and a page script could read it there. ${here ? 'Reload the page' : `Reload tab ${this.s.ids.get(other)}`} (navigate, action "reload"), which keeps you signed in, and run the script then. snapshot, read and act work without that.`, { page: this.s.ids.get(other), reason: 'saved_sign_in' });
      }
    }
    // Noted before it runs, so that a script cannot slip in while a sign-in is being offered.
    if (origin.startsWith('https:')) this.scripted.set(page, { origin, document: await documentIdOf(page) });
    for (const known of this.scripted.keys()) if (known.isClosed()) this.scripted.delete(known);
  }

  private async isScripted(page: Page, origin: string): Promise<boolean> {
    for (const [other, ran] of this.scripted) {
      if (other.isClosed()) { this.scripted.delete(other); continue; }
      if (ran.origin === origin && other.context() === page.context() && (await documentIdOf(other) ?? ran.document) === ran.document) return true;
    }
    return false;
  }

  private scrubbed(entry: Entry, text: string): string {
    const values = [entry.secret, entry.user].filter(value => value.length > 2);
    return values.reduce((left, value) => left.replaceAll(value, HIDDEN), typedPasswords.scrub(text, () => HIDDEN));
  }

  /** The text of a page without what was typed into this very document: there also the account is nobody's to read. */
  async hide<T extends string>(page: Page, text: T): Promise<string> {
    const entry = this.entries.get(page);
    if (!entry || ![entry.user, entry.secret].some(value => value && text.includes(value))) return text;
    const now = await documentIdOf(page);
    return now === undefined || entry.documents.has(now) ? this.scrubbed(entry, text) : text;
  }

  async hideItems(page: Page, items: CapturedItem[], document?: string): Promise<void> {
    const entry = this.entries.get(page);
    if (!entry) return;
    const now = document ?? await documentIdOf(page);
    if (now !== undefined && !entry.documents.has(now)) return;
    for (const item of items) { item.name = this.scrubbed(entry, item.name); item.state = this.scrubbed(entry, item.state); }
  }

  // ----- a person's hand on them -----

  async list(): Promise<{ settings: LoginSettings; available: boolean; accounts: AccountInfo[] }> {
    await this.adopted();
    const available = await this.vault.available();
    return { settings: this.policy.settings(), available, accounts: available ? await this.vault.list() : [] };
  }

  settings(patch?: unknown): LoginSettings {
    const next = this.policy.settings(patch);
    if (patch !== undefined) this.s.audit.record({ action: 'signin.settings', status: 'info', detail: { ...next } });
    return next;
  }

  /** `name`: the whole account name, for `rename`. */
  async edit(id: string, verb: 'pause' | 'resume' | 'choose' | 'rename' | 'remove', name?: unknown): Promise<void> {
    await this.adopted();
    const site = (await this.vault.list()).find(item => item.id === id);
    if (verb === 'remove') await this.vault.remove(id);
    else if (verb === 'rename') await this.vault.rename(id, name);
    else if (verb === 'choose') await this.vault.choose(id);
    else await this.vault.pause(id, verb === 'pause');
    this.s.audit.record({ action: 'signin.edit', status: 'success', detail: { verb, site: site?.origin, account: site?.account, profile: site?.profile } });
  }
}

export type { LoginSecret };
