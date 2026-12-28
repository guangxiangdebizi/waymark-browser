import { isDeepStrictEqual } from 'node:util';
import { join, relative } from 'node:path';
import type { ProfileOptions } from '../core/options.js';
import type { HostOsFamily } from '../core/personaSpec.js';
import type { SecretStore } from '../core/secrets/SecretStore.js';
import type { JarCookie, JarPort, OpeningBrowser } from '../core/syncPorts.js';
import { refusal, WaymarkError } from '../errors.js';
import { type Claim, type Computer, Lease, type LeaseTools, markOf, type Space } from './claims.js';
import { ContentStore } from './content.js';
import { agreementOf, type Reason, reasonsFor } from './agreements.js';
import { buildTree, hasSiteData, marksOf, mergeSettings, sharedSettings, showsOf, type SharedSettings, sourcesOf, treeBytes, treeContent } from './payload.js';
import { clearLeftovers, Incomplete, placeVersion, type Target } from './place.js';
import { lockedBy, needsPerson, offlineOpen, severalVersions } from './problems.js';
import { clearOld } from './retention.js';
import { dropJar, type KnownVersion, type ProfileState, readJar, readState, writeJar, writeState } from './state.js';
import { isOffline } from './storage/offline.js';
import type { Vault } from './vault.js';
import { lineage, MAX_ANCESTORS, type Picture, piecesOf, putTree, standing, type Standing, type Tree, treeOf, type Version, VersionList, type VersionRecord } from './versions.js';

/** What the sync of one profile needs from the rest of Waymark. */
export interface ProfileHost {
  dir: string;
  store: SecretStore;
  system: HostOsFamily;
  /** Undefined for `default`, whose settings belong to the computer. */
  options(): ProfileOptions | undefined;
  group(): string | undefined;
  saveSettings(options: ProfileOptions, group: string | undefined): void;
  /** The browser that would open it here now. */
  browser(): Promise<{ engine: string; folder: string; version?: string }>;
  /** The cookies of its closed browser. */
  closedJar(userDir: string, engine: string): Promise<JarCookie[]>;
  /** What the browser's own record says about its last end, when nobody here saw it: closed the ordinary way since `since`. */
  endedCleanly?(folder: string, since: string): boolean;
  /** False where the system does not let the browser encrypt, so that it writes no cookie to its files (#143). */
  keepsCookies?(): Promise<boolean>;
  /** Older cookies that this process or its files still hold for the profile. */
  forgetCookies(): void;
  /** Whether a browser of the profile runs or a tab of it is open. */
  inUse(): boolean;
  /** Something a person may want to see has changed. */
  changed(event: SyncEvent): void;
}
export type SyncEvent = { kind: 'sent' | 'taken' | 'conflict' | 'review' | 'overlap' | 'problem' | 'state'; detail?: Record<string, unknown> };

const known = ({ id, gen, at, computer, content, ...rest }: Version): KnownVersion => ({ id, gen, at, computer, content, ancestors: lineage(rest) });
/** A claim is written again this often while the profile is open, so that others see a recent sign of life. */
const RENEW_MS = 4 * 60_000;
/** What the storage said when it was last asked, for people to read. */
export interface View { at: string; claims: Claim[]; standing: Standing; versions: Version[]; reasons: Reason[] }
/** How long closing a browser waits for its version to be sent; a slow storage goes on behind it. */
const CLOSE_WAIT_MS = 10_000;

/** One profile that is kept in sync (#123): opening, closing, sending, taking, and a person's decisions. One thing at a time. */
export class SyncedProfile {
  private state: ProfileState;
  private turn: Promise<unknown> = Promise.resolve();
  private sending?: AbortController;
  private readonly leases = new Map<string, Lease>();
  private readonly list: VersionList;
  /** Cookies seen while the browser ran, for one that a person closes at its own window. */
  private seen?: JarCookie[];
  private captured = false;
  /** Other computers that say they have it open while it is open here. */
  overlap: Claim[] = [];
  problem?: { code: string; message: string; at: string; reason?: string };
  view?: View;
  /** It is being sent now. */
  busy = false;
  private renewed = 0;

  constructor(readonly name: string, readonly host: ProfileHost, readonly vault: Vault, private readonly tools: LeaseTools) {
    const state = readState(host.dir);
    if (!state) throw new Error(`${name} is not kept in sync`);
    this.state = state;
    this.list = new VersionList(tools.storage);
  }

  get now(): Readonly<ProfileState> { return this.state; }
  save(change: Partial<ProfileState> = {}): void { this.state = Object.fromEntries(Object.entries({ ...this.state, ...change }).filter(([, value]) => value !== undefined)) as unknown as ProfileState; writeState(this.host.dir, this.state); }

  inTurn<T>(work: () => Promise<T>): Promise<T> { const next = this.turn.then(work, work); this.turn = next.catch(() => undefined); return next; }

  private lease(space: Space): Lease {
    let lease = this.leases.get(space.tag);
    if (!lease) this.leases.set(space.tag, lease = new Lease(space, this.tools));
    return lease;
  }

  private target(folder = this.state.folder ?? ''): Target { return { profileDir: this.host.dir, browserDir: join(this.host.dir, folder, 'Default'), host: this.host.system }; }

  // ----- what the storage has -----
  async claims(spaces: Space[]): Promise<Claim[]> { return (await Promise.all(spaces.map(space => this.lease(space).all()))).flat().filter(claim => claim.computer.id !== this.tools.me.id); }
  async inTheWay(spaces: Space[]): Promise<Claim[]> { return (await Promise.all(spaces.map(space => this.lease(space).others(this.state.over)))).flat(); }
  async picture(spaces: Space[]): Promise<Picture> { return await this.list.look(spaces, await this.claims(spaces)); }

  private async takeLease(spaces: Space[]): Promise<void> {
    const [space, ...older] = spaces, version = this.state.base && markOf(this.state.base);
    const others = (await Promise.all(older.map(item => this.lease(item).others(this.state.over)))).flat().filter(claim => claim.phase !== 'asking');
    const holder = others[0] ?? await this.lease(space).take(version, this.state.over);
    if (holder) throw lockedBy(this.name, holder);
  }

  /** Looks at the storage for `view`. */
  async glance(given?: Space[]): Promise<View | undefined> {
    const spaces = given ?? await this.vault.spaces(this.name);
    if (!spaces.length) return undefined;
    const claims = await this.claims(spaces), picture = await this.list.look(spaces, claims), stand = standing(picture, this.state.base);
    const { version } = 'tip' in stand ? await this.host.browser() : { version: undefined };
    const reasons = 'tip' in stand ? reasonsFor(stand.tip, { me: this.tools.me, browserVersion: version, options: this.host.options(), agreed: this.state.agreed ?? [] }) : [];
    if (stand.kind === 'several' && this.view?.standing.kind !== 'several') this.host.changed({ kind: 'conflict', detail: { computers: stand.tips.map(tip => tip.computer.name) } });
    return this.view = { at: new Date().toISOString(), claims: claims.filter(claim => claim.phase === 'review' || claim.phase === 'held'), standing: stand, versions: picture.versions, reasons };
  }

  private async release(spaces: Space[]): Promise<void> { await this.lease(spaces[0]).release(this.state.base && markOf(this.state.base)); }

  // ----- a browser starts -----
  async before(browser: OpeningBrowser): Promise<void> {
    const folder = relative(this.host.dir, browser.userDir).replaceAll('\\', '/');
    // A second browser of the same profile, for the sites a rule sends to another engine: it has storage of its own.
    if (this.state.open && this.state.open.folder !== folder && this.host.inUse()) return;
    this.sending?.abort();
    await this.inTurn(async () => {
      await this.endedUnseen();
      this.renewed = Date.now();
      await this.finishPlacing();
      await this.enter(folder, browser);
      this.overlap = []; this.seen = undefined; this.captured = false;
      this.save({ open: { folder, since: new Date().toISOString() }, folder, engine: browser.engine, ...(browser.version ? { browserVersion: browser.version } : {}), changed: true });
      this.host.changed({ kind: 'state' });
    });
  }

  private async enter(folder: string, browser: OpeningBrowser): Promise<void> {
    let spaces: Space[];
    try { spaces = await this.vault.spaces(this.name); if (spaces.length) await this.takeLease(spaces); }
    catch (error) {
      if (!isOffline(error)) throw error;
      // With the lease still here from the last time nobody else was let in, so nothing can be newer.
      if (this.state.anyway || this.state.held) return;
      throw offlineOpen(this.name, error as WaymarkError);
    }
    this.save({ held: true });
    if (!spaces.length || this.state.review) return;
    try { await this.bringUpToDate(spaces, folder, browser.version); }
    catch (error) {
      if (this.state.anyway && error instanceof WaymarkError && error.code !== 'PROFILE_BUSY') return;
      await this.letGo(spaces);
      throw error;
    }
  }

  private async letGo(spaces: Space[]): Promise<void> { await this.release(spaces); this.save({ held: undefined }); }

  private async bringUpToDate(spaces: Space[], folder: string, version?: string): Promise<void> {
    const picture = await this.picture(spaces), stand = standing(picture, this.state.base), moved = this.state.folder !== undefined && this.state.folder !== folder;
    switch (stand.kind) {
      case 'arriving': throw needsPerson(this.name, 'arriving', { from: picture.expected[0]?.computer ?? picture.tips[0]?.computer.name });
      case 'several': await this.keepOwn(spaces); throw severalVersions(this.name, stand.tips);
      case 'empty': case 'behind': return;
      case 'same': if (moved) await this.changeFolder(spaces, folder, picture); return;
      default:
        if (stand.kind === 'apart' || this.state.changed || moved && await this.used(folder)) {
          if (moved && !this.state.changed) this.save({ folder, changed: true });
          await this.keepOwn(spaces);
          throw severalVersions(this.name, (await this.picture(spaces)).tips);
        }
        await this.take(stand.tip, folder, version);
    }
  }

  /** Another browser than last time opens it here: the profile goes on in that one's folder, unless there is something in it already. */
  private async changeFolder(spaces: Space[], folder: string, picture: Picture): Promise<void> {
    if (this.state.changed) await this.push(spaces, 'sent');
    if (!await this.used(folder)) { const base = (await this.picture(spaces)).versions.find(({ id }) => id === this.state.base?.id) ?? picture.tips[0]; await this.take(base, folder); return; }
    dropJar(this.host.store, this.host.dir);
    // It never had to do with the version kept until now, so it stands beside it and a person chooses.
    this.save({ folder, changed: true, base: undefined, files: undefined });
    await this.keepOwn(spaces);
    throw severalVersions(this.name, (await this.picture(spaces)).tips);
  }

  private async used(folder: string): Promise<boolean> {
    if (await hasSiteData(this.target(folder).browserDir)) return true;
    return (await this.host.closedJar(join(this.host.dir, folder), this.state.engine ?? 'chromium')).length > 0;
  }

  /** What only this computer has becomes a version of its own, so that no choice can lose it. */
  private async keepOwn(spaces: Space[]): Promise<void> { if (this.state.changed) await this.push(spaces, 'sent', true); }

  // ----- taking a version -----
  private async take(version: Version, folder: string, browserVersion?: string): Promise<void> {
    const [reason] = reasonsFor(version, { me: this.tools.me, browserVersion, options: this.host.options(), agreed: this.state.agreed ?? [] });
    if (reason) throw needsPerson(this.name, reason.reason, reason.detail);
    await this.put(version, folder);
  }

  private async put(version: Version, folder: string): Promise<void> {
    const content = new ContentStore(version.space, this.tools.storage), tree = await treeOf(version, this.tools.storage, content);
    if (!tree) throw needsPerson(this.name, 'arriving', { from: version.computer.name });
    const { keys } = version.space, stamp = Date.now().toString(36), same = this.state.folder === folder && this.state.keyId === keys.id;
    this.save({ placing: { version: markOf(version), stamp }, folder });
    let placed;
    try { placed = await placeVersion(tree, content, this.target(folder), same ? this.state.files ?? {} : {}, stamp); }
    catch (error) { this.save({ placing: undefined }); throw error instanceof Incomplete ? needsPerson(this.name, 'arriving', { from: version.computer.name, part: error.path }) : error; }
    writeJar(this.host.store, this.host.dir, placed.cookies);
    this.host.forgetCookies();
    this.takeSettings(placed.settings, version);
    this.save({ base: known(version), changed: undefined, placing: undefined, keyId: keys.id, files: placed.files });
    this.host.changed({ kind: 'taken', detail: { from: version.computer.name, at: version.at } });
  }

  private takeSettings(incoming: SharedSettings | undefined, { space }: Version): void {
    const local = this.host.options();
    if (!incoming || !local) return;
    const next = mergeSettings(space.keys, local, incoming, this.state.fields);
    if (!isDeepStrictEqual(next, local) || (incoming.group ?? '') !== (this.host.group() ?? '')) this.host.saveSettings(next, incoming.group);
    this.save({ fields: marksOf(space.keys, incoming) });
  }

  /** A process that was killed while it put a version in place: once more from the start. */
  private async finishPlacing(): Promise<void> {
    const { placing, folder = '' } = this.state;
    if (!placing) return;
    await clearLeftovers(this.target(folder), placing.stamp);
    const spaces = await this.vault.spaces(this.name), version = (await this.list.look(spaces)).versions.find(({ id }) => id === placing.version.id);
    if (!version) throw needsPerson(this.name, 'arriving', {});
    await this.put(version, folder);
  }

  // ----- while it runs, and when it ends -----
  async opened(jar: JarPort): Promise<void> {
    const cookies = this.state.review ? undefined : readJar(this.host.store, this.host.dir);
    const { refused } = cookies ? await jar.replace(cookies) : { refused: [] };
    if (this.state.open) this.save({ open: { ...this.state.open, given: true } });
    if (refused.length) this.host.changed({ kind: 'problem', detail: { refusedCookies: refused.slice(0, 20), count: refused.length } });
  }

  /** From time to time while it runs. */
  async look(jar?: JarPort): Promise<void> { const cookies = await jar?.read().catch(() => undefined); if (cookies?.length) this.seen = cookies; }

  async closing(jar: JarPort): Promise<void> { this.seen = this.withSession(await jar.read()); this.captured = true; }

  /** After a start of Waymark. `runs`: its browser was handed over and is still open; else it ended with nobody here to see. */
  async resume(runs: boolean): Promise<void> { await this.inTurn(async () => { if (!runs) await this.endedUnseen(); }); }

  /** Closed by whoever held it between two starts of Waymark (#142), or by a person meanwhile: that is a normal end too (#214). */
  private async endedUnseen(): Promise<void> {
    const { open } = this.state;
    if (open) await this.ended(Boolean(this.host.endedCleanly?.(open.folder, open.since)), 'stopped').catch(() => undefined);
  }

  /** Sync is turned on for a closed profile. What it has already becomes a version, or, where there is one, stands beside it. */
  async begin(): Promise<void> {
    await this.inTurn(async () => {
      const { versions } = await this.picture(await this.vault.spaces(this.name));
      // The first one is sent even when nobody has used the profile yet: its settings and its device are something too.
      if (!versions.length || await this.used(this.state.folder ?? '')) this.save({ changed: true });
    });
  }

  /** Sync is turned on while its browser runs. */
  async adopt(folder: string): Promise<void> {
    await this.inTurn(async () => {
      await this.takeLease(await this.vault.spaces(this.name));
      this.renewed = Date.now();
      this.save({ held: true, changed: true, folder, open: { folder, since: new Date().toISOString(), given: true } });
    });
  }

  private endedBadly(why: 'crash' | 'stopped'): void {
    // It never had its cookies, so nobody has used it: there is nothing to look at.
    if (!this.state.open?.given) { this.save({ open: undefined }); return; }
    this.save({ open: undefined, review: this.state.review ?? { since: new Date().toISOString(), why } });
    this.host.changed({ kind: 'review', detail: { why } });
  }

  private async ended(clean: boolean, why: 'crash' | 'stopped'): Promise<void> {
    if (!clean) { this.endedBadly(why); return; }
    const { given } = this.state.open!;
    this.save({ open: undefined });
    // One that never got as far as its cookies has none to tell of; those kept here are still the ones.
    if (this.state.review || !given && readJar(this.host.store, this.host.dir)) return;
    // Those of the time before must not come back if the new ones cannot be read now; sending asks for them again.
    dropJar(this.host.store, this.host.dir);
    writeJar(this.host.store, this.host.dir, await this.lastCookies());
  }

  async closed(clean: boolean): Promise<void> {
    if (!this.state.open) return;
    await this.inTurn(() => this.ended(clean, 'crash'));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_WAIT_MS); });
    await Promise.race([this.catchUp(), late]);
    clearTimeout(timer);
    this.host.changed({ kind: 'state' });
  }

  /**
   * A browser's session ends with its last window, and the cookies that sites keep for the session are gone then, all of
   * them. Here the session goes on, as it does for a profile that is parked (#100), so those seen last are added. While
   * one of them is still there the session was not over, and what is missing was deleted on purpose.
   */
  private withSession(now: JarCookie[]): JarCookie[] {
    const key = (cookie: JarCookie) => `${cookie.domain}|${cookie.path}|${cookie.name}`, there = new Set(now.map(key));
    const session = (this.seen ?? []).filter(cookie => cookie.session === true || Number(cookie.expires) <= 0);
    return session.some(cookie => there.has(key(cookie))) ? now : [...now, ...session];
  }

  /** Closed at its own window, it was gone before it could be asked: what is on its disk, and the cookies of the session as last seen. */
  private async lastCookies(): Promise<JarCookie[]> {
    if (this.seen && (this.captured || await this.host.keepsCookies?.() === false)) return this.seen;
    return this.withSession(await this.host.closedJar(join(this.host.dir, this.state.folder ?? ''), this.state.engine ?? 'chromium'));
  }

  /** Whatever is due and needs nobody: send what changed, take what is newer, say that it is still open. Failures are kept to be shown. */
  async catchUp(): Promise<void> {
    try { await this.inTurn(async () => { try { await this.due(); } finally { await this.glance().catch(() => undefined); } }); this.problem = undefined; }
    catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      const next = { code: error instanceof WaymarkError ? error.code : 'ERROR', message: error instanceof Error ? error.message : String(error), at: new Date().toISOString(), ...(error instanceof WaymarkError && typeof error.data.reason === 'string' ? { reason: error.data.reason } : {}) };
      const news = this.problem?.message !== next.message;
      this.problem = next;
      if (news && next.code !== 'SYNC_CONFLICT') this.host.changed({ kind: 'problem', detail: { code: next.code, message: next.message } });
    }
  }

  private async due(): Promise<void> {
    const spaces = await this.vault.spaces(this.name);
    if (!spaces.length) return;
    if (this.state.open) {
      const lease = this.lease(spaces[0]), due = Date.now() - this.renewed >= RENEW_MS;
      const others = due ? await lease.renew() : await lease.others(), before = this.overlap.map(claim => claim.computer.id).join();
      if (due) this.renewed = Date.now();
      this.overlap = others.filter(claim => claim.phase === 'held');
      if (this.overlap.length && this.overlap.map(claim => claim.computer.id).join() !== before) this.host.changed({ kind: 'overlap', detail: { computers: this.overlap.map(claim => claim.computer.name) } });
      return;
    }
    if (this.state.review) { await this.lease(spaces[0]).review(); return; }
    if (this.state.changed || this.settingsChanged(spaces[0])) { await this.push(spaces, this.state.held ? 'closed' : 'sent'); return; }
    if (this.state.held) await this.letGo(spaces);
    if (this.host.inUse() || (await this.inTheWay(spaces)).length) return;
    const stand = standing(await this.picture(spaces), this.state.base);
    if (stand.kind !== 'newer' && stand.kind !== 'foreign') return;
    // What a person has to agree to first waits until they open it, or say so.
    if (!reasonsFor(stand.tip, { me: this.tools.me, browserVersion: (await this.host.browser()).version, options: this.host.options(), agreed: this.state.agreed ?? [] }).length) await this.put(stand.tip, this.state.folder ?? '');
  }

  private shared(): SharedSettings | undefined { const options = this.host.options(); return options && sharedSettings(options, this.host.group()); }
  private settingsChanged(space: Space): boolean {
    const settings = this.shared();
    return Boolean(settings && this.state.fields && this.state.keyId === space.keys.id && !isDeepStrictEqual(marksOf(space.keys, settings), this.state.fields));
  }

  // ----- sending -----
  /** Everything a version consists of first, the version itself last, and then the lease: whoever sees the end can have the whole. */
  async push(spaces: Space[], why: VersionRecord['why'], apart = false, parents?: Version[]): Promise<Version | undefined> {
    this.busy = true;
    try { return await this.send(spaces, why, apart, parents); } finally { this.busy = false; }
  }

  private async send(spaces: Space[], why: VersionRecord['why'], apart: boolean, parents?: Version[]): Promise<Version | undefined> {
    const { signal } = this.sending = new AbortController(), [space] = spaces, content = new ContentStore(space, this.tools.storage);
    const jar = readJar(this.host.store, this.host.dir) ?? await this.host.closedJar(join(this.host.dir, this.state.folder ?? ''), this.state.engine ?? 'chromium');
    writeJar(this.host.store, this.host.dir, jar);
    const settings = this.shared(), cache = { keyId: this.state.keyId, files: this.state.files ?? {} }, { browserDir } = this.target();
    const tree = await buildTree(await sourcesOf(this.host.dir, browserDir, jar, settings), content, space.keys.id, cache, signal), same = treeContent(space.keys, tree), { base } = this.state;
    const picture = await this.picture(spaces), stand = standing(picture, base);
    signal.throwIfAborted();
    // Turned off here and on again, or brought by a backup: what is here is a version that is there already, not another one.
    const twin = base || parents || why === 'aside' ? undefined : picture.versions.find(({ content }) => content === same);
    if (twin) { this.save({ base: known(twin) }); return await this.nothingNew(spaces, cache, settings); }
    if (stand.kind === 'same' && same === base?.content && !parents && why !== 'aside') return await this.nothingNew(spaces, cache, settings);
    const record: VersionRecord = {
      v: 1, profile: this.name, gen: Math.max(base?.gen ?? 0, ...(parents ?? []).map(({ gen }) => gen)) + 1, computer: this.tools.me, at: new Date(this.tools.storage.clock?.() ?? Date.now()).toISOString(), why,
      parents: parents?.map(({ id }) => id) ?? (base ? [base.id] : []), ancestors: [...new Set([...(parents ?? []).flatMap(lineage), ...(base?.ancestors ?? [])])].slice(0, MAX_ANCESTORS),
      browser: { engine: this.state.engine ?? 'chromium', ...(this.state.browserVersion ? { version: this.state.browserVersion } : {}) }, shows: showsOf(this.host.dir), ...(settings?.here ? { here: settings.here } : {}),
      tree: await putTree(tree, content), content: same, files: tree.files.length, bytes: treeBytes(tree), sent: content.sent.bytes
    };
    let beside = apart || !parents && !['same', 'empty', 'behind'].includes(stand.kind), added = await this.list.add(space, record, beside);
    // Another computer was first with this number: this version stands beside its.
    if (!added) { beside = true; added = await this.list.add(space, record, true); }
    if (!added) throw refusal('sync-write', `The version of ${this.name} could not be added to the storage. This computer's copy is unchanged; it is tried again.`);
    if (why === 'aside') return added;
    this.save({ base: known(added), changed: undefined, anyway: undefined, over: undefined, keyId: space.keys.id, files: cache.files, ...(settings ? { fields: marksOf(space.keys, settings) } : {}) });
    this.host.changed({ kind: 'sent', detail: { files: record.files, bytes: record.bytes, sentBytes: record.sent, sentPieces: content.sent.pieces } });
    await this.checkArrived(space, added, tree);
    if (!apart) await this.afterSending(spaces, added, beside);
    return added;
  }

  private async nothingNew(spaces: Space[], cache: { keyId?: string; files: ProfileState['files'] }, settings?: SharedSettings): Promise<undefined> {
    this.save({ changed: undefined, anyway: undefined, over: undefined, keyId: cache.keyId, files: cache.files, ...(settings ? { fields: marksOf(spaces[0].keys, settings) } : {}) });
    if (this.state.held) await this.letGo(spaces);
    return undefined;
  }

  /** Another computer may have cleared a piece away in the moment this version began to count on it. It is still here, so it goes up again. */
  private async checkArrived(space: Space, added: Version, tree: Tree): Promise<void> {
    if (!(await new ContentStore(space, this.tools.storage).missing(piecesOf(added, tree))).length) return;
    const { browserDir } = this.target(), again = new ContentStore(space, this.tools.storage);
    await putTree(await buildTree(await sourcesOf(this.host.dir, browserDir, readJar(this.host.store, this.host.dir) ?? [], this.shared()), again, space.keys.id, { files: {} }), again);
  }

  /**
   * Two computers may have sent at the same moment. Both versions are there, and whoever finds the other says so. Where
   * the storage lets one of two writers in, that is the second one; elsewhere it is the later one, or both.
   */
  private async afterSending(spaces: Space[], added: Version, beside: boolean): Promise<void> {
    const picture = await this.picture(spaces), { tips } = picture;
    try { if (tips.length === 1) this.save({ cleaned: await clearOld(this.list, picture, this.tools.storage, this.state.cleaned) }); }
    finally { if (this.state.held) await this.letGo(spaces); }
    if (tips.length > 1 && (beside || added.space.keys.protocol === 'claims')) throw severalVersions(this.name, tips);
  }

  // ----- a person decides -----
  private assertClosed(): void { if (this.state.open || this.host.inUse()) throw new WaymarkError('PROFILE_BUSY', `Profile ${this.name} is open here. Close its tabs first. Nothing was changed.`, { profile: this.name }); }

  private needsReview(): void { if (this.state.review) throw needsPerson(this.name, 'review'); }

  /** Sends what is here now, or says why not. */
  async sendNow(): Promise<Version | undefined> {
    this.assertClosed();
    this.needsReview();
    return await this.inTurn(async () => { const spaces = await this.vault.spaces(this.name); try { return await this.push(spaces, 'sent'); } finally { await this.glance(spaces).catch(() => undefined); } });
  }

  /** Takes what is newest now, after sending what only this computer has. */
  async takeNow(): Promise<boolean> {
    this.assertClosed();
    this.needsReview();
    return await this.inTurn(async () => {
      const spaces = await this.vault.spaces(this.name), before = this.state.base?.id;
      try { await this.bringUpToDate(spaces, this.state.folder ?? '', (await this.host.browser()).version); if (this.state.changed) await this.push(spaces, 'sent'); }
      finally { await this.glance(spaces).catch(() => undefined); }
      return this.state.base?.id !== before;
    });
  }

  /** `keep`: `here`, `there`, or the start of a version's id. What is not chosen stays in the storage. */
  async decide(keep: string): Promise<Version | undefined> {
    this.assertClosed();
    return await this.inTurn(async () => {
      const spaces = await this.vault.spaces(this.name);
      await this.takeLease(spaces);
      this.save({ held: true });
      try { return await this.settle(spaces, keep); }
      finally {
        if (this.state.held && !this.state.review && !this.state.changed) await this.letGo(spaces).catch(() => undefined);
        await this.glance(spaces).catch(() => undefined);
      }
    });
  }

  private async settle(spaces: Space[], keep: string): Promise<Version | undefined> {
    const reviewing = this.state.review;
    if (reviewing && keep === 'here') { dropJar(this.host.store, this.host.dir); this.save({ review: undefined, changed: true }); return await this.push(spaces, 'sent'); }
    if (reviewing) { dropJar(this.host.store, this.host.dir); await this.push(spaces, 'aside'); }
    else if (this.state.changed) await this.push(spaces, 'sent', true);
    const picture = await this.picture(spaces), chosen = this.pick(picture, keep), { base, folder = '' } = this.state;
    if (reviewing) this.save({ review: undefined, changed: undefined });
    if (reviewing || chosen.id !== base?.id) await this.put(chosen, folder);
    // Going back to what is newest already is no new version.
    if (picture.tips.length === 1 && picture.tips[0].id === chosen.id) return chosen;
    return await this.push(spaces, 'chosen', false, picture.tips);
  }

  private pick({ versions, tips }: Picture, keep: string): Version {
    const own = this.state.base?.id, found = keep === 'here' ? versions.filter(({ id }) => id === own) : keep === 'there' ? tips.filter(({ id }) => tips.length === 1 || id !== own) : /^[0-9a-f]{6,}$/.test(keep) ? versions.filter(({ id }) => id.startsWith(keep)) : [];
    if (found.length === 1) return found[0];
    throw refusal('sync-version', `${found.length ? 'More than one version fits' : 'There is no such version'}. Choose one of: ${versions.slice(0, 12).map(({ id, computer, at }) => `${id.slice(0, 8)} (${computer.name}, ${at})`).join('; ') || 'none yet'}, or \`here\` / \`there\`. Nothing was changed.`);
  }

  /** The next start goes on with this computer's copy, whoever else has it open and whatever is newer. */
  async openAnyway(): Promise<void> {
    await this.inTurn(async () => {
      let over = this.state.over;
      try { over = Object.fromEntries((await this.claims(await this.vault.spaces(this.name))).filter(claim => claim.phase !== 'free').map(claim => [claim.computer.id, claim.seq])); } catch (error) { if (!isOffline(error)) throw error; }
      this.save({ anyway: true, over });
    });
  }

  /** A person has read why the newest version may not fit this computer, and wants it here all the same. */
  async agree(browserVersion?: string): Promise<void> {
    this.assertClosed();
    await this.inTurn(async () => {
      const { tips } = await this.picture(await this.vault.spaces(this.name));
      const reasons = tips.flatMap(tip => reasonsFor(tip, { me: this.tools.me, browserVersion, options: this.host.options(), agreed: [] }));
      this.save({ agreed: [...new Set([...this.state.agreed ?? [], ...reasons.map(agreementOf)])] });
      await this.glance();
    });
  }

  /** Sync is turned off here: the lease goes, the versions stay for the other computers. False: the storage could not be told. */
  async leave(): Promise<boolean> {
    this.sending?.abort();
    return await this.inTurn(async () => {
      try { const spaces = await this.vault.spaces(this.name); if (spaces.length && this.state.held) await this.letGo(spaces); return true; }
      catch (error) { if (isOffline(error)) return false; throw error; }
    });
  }
}
export type { Computer };
