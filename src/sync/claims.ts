import type { SyncStorage } from '../core/syncPorts.js';
import { openObject, sealObject, type SyncKeys } from './keys.js';
import { offline } from './storage/offline.js';
import { claimName, leaseFolder, parseClaim } from './layout.js';

/**
 * Who has a profile open (#123). `held` is a browser that runs; `review` one that ended badly, whose computer still has
 * something to say; `asking` is on the way to `held`; `free` is over, and names the version it left behind, so that
 * another computer notices when the end arrives before the version does.
 */
export type ClaimPhase = 'asking' | 'held' | 'review' | 'free';
export interface Computer { id: string; name: string; os: string }
export interface Claim { v: 1; computer: Computer; seq: number; phase: ClaimPhase; since: string; seen: string; /** The newest version this computer knew. */ version?: VersionMark; /** Claims a person decided to pass over: computer → number. */ over?: Record<string, number> }

/** A version by its name and its place in the row, which says how old it is when nobody has it any more. */
export interface VersionMark { id: string; gen: number }
export const markOf = ({ id, gen }: VersionMark): VersionMark => ({ id, gen });

export interface Space { keys: SyncKeys; tag: string }
/** What a lease needs from the outside, so that tests can turn the clock and the waiting. */
export interface LeaseTools { storage: SyncStorage; me: Computer; now?: () => number; sleep?: (ms: number) => Promise<void> }

const CLAIM_BYTES = 64 * 1024;
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
/** How long the computer that goes first waits for the other to step back, before it takes it for gone. */
const STEP_BACK_MS = 5000;

const blocks = (claim: Claim, mine: Claim | undefined): boolean => claim.phase !== 'free' && (mine?.over?.[claim.computer.id] ?? -1) < claim.seq;

/**
 * The lease of one profile. Two ways to keep it, by what the storage can do:
 *
 * - `swap`: one object, changed only from the version that was read. The storage itself lets one computer in.
 * - `claims`: each computer writes only its own files and reads those of the others. Whoever says `held` looks once
 *   more, and gives way when somebody else says so too; of two that ask at once the lower id goes first. On storage
 *   that all computers see at the same moment (one disk, a share without caching) this never lets two in, since the
 *   later of two writers must see the earlier. In a folder that a provider copies around, a claim that has not arrived
 *   cannot be seen by anyone, so there it is a warning sign and not a lock; what follows is found by `overlapping`.
 */
export class Lease {
  mine?: Claim;
  private tag?: string;

  constructor(private readonly space: Space, private readonly tools: LeaseTools) {}

  private get swaps(): boolean { return this.space.keys.protocol === 'swap' && Boolean(this.tools.storage.replace); }
  private time(): string { return new Date(this.tools.storage.clock?.() ?? this.tools.now?.() ?? Date.now()).toISOString(); }
  private name(file: string): string { return `${leaseFolder(this.space.tag)}/${file}`; }
  private seal(claim: Claim): Promise<Buffer> { return sealObject(this.space.keys, `lease ${this.space.tag}`, Buffer.from(JSON.stringify(claim))); }
  private async open(data: Buffer): Promise<Claim | undefined> {
    const text = await openObject(this.space.keys, `lease ${this.space.tag}`, data, CLAIM_BYTES);
    return text && JSON.parse(text.toString('utf8')) as Claim;
  }

  /** The latest claim of each computer that can be read, this one included. */
  async all(): Promise<Claim[]> {
    if (this.swaps) {
      const found = await this.tools.storage.read(this.name('now.wmk'));
      this.tag = found?.tag;
      const claim = found && await this.open(found.data);
      if (claim?.computer.id === this.tools.me.id) this.mine = claim;
      return claim ? [claim] : [];
    }
    const latest = new Map<string, Claim>();
    const named = (await this.tools.storage.list(leaseFolder(this.space.tag))).flatMap(file => parseClaim(file) ?? []).sort((a, b) => b.seq - a.seq);
    for (const { file, writer, seq } of named) {
      if ((latest.get(writer)?.seq ?? -1) >= seq) continue;
      // Gone between the listing and the read: its computer has just written the next one, which the caller will see.
      const found = await this.tools.storage.read(this.name(file)), claim = found && await this.open(found.data);
      if (claim && claim.computer.id === writer) latest.set(writer, claim);
    }
    const mine = latest.get(this.tools.me.id);
    if (mine && mine.seq >= (this.mine?.seq ?? -1)) this.mine = mine;
    return [...latest.values()];
  }

  /** The claims of other computers that stand in the way. */
  async others(over?: Record<string, number>): Promise<Claim[]> {
    const mine = over ? { ...this.mine, over } as Claim : this.mine;
    return (await this.all()).filter(claim => claim.computer.id !== this.tools.me.id && blocks(claim, mine));
  }

  private async write(phase: ClaimPhase, more: Partial<Claim> = {}): Promise<boolean> {
    const now = this.time(), before = this.mine;
    const claim: Claim = { v: 1, computer: this.tools.me, seq: (before?.seq ?? 0) + 1, phase, seen: now, version: before?.version,
      since: before && before.phase !== 'free' && phase !== 'free' ? before.since : now, ...(phase === 'free' ? {} : { over: before?.over }), ...more };
    const done = this.swaps ? await this.swap(claim) : await this.append(claim);
    if (done) this.mine = claim;
    return done;
  }

  private async swap(claim: Claim): Promise<boolean> {
    const key = this.name('now.wmk'), data = await this.seal(claim);
    const result = this.tag ? await this.tools.storage.replace!(key, data, this.tag) : await this.tools.storage.create(key, data);
    this.tag = result ? result.tag : undefined;
    return Boolean(result);
  }

  private async append(claim: Claim): Promise<boolean> {
    const { storage, me } = this.tools;
    while (!await storage.create(this.name(claimName(me.id, claim.seq)), await this.seal(claim))) claim.seq++;
    // The one before is of no use to anyone; a reader that is between listing and reading asks again.
    if (this.mine) await storage.remove(this.name(claimName(me.id, this.mine.seq))).catch(() => undefined);
    return true;
  }

  /** Takes the lease, or names who has it. `over`: claims a person passed over, by computer and number. */
  async take(version: VersionMark | undefined, over?: Record<string, number>): Promise<Claim | undefined> {
    await this.all();
    // Still this computer's, from before a restart or a storage that was away for a while.
    if (this.mine && this.mine.phase !== 'free' && this.mine.phase !== 'asking') { if (await this.write('held', { version })) return undefined; }
    return this.swaps ? await this.takeBySwap(version, over) : await this.takeByClaim(version, over);
  }

  private async takeBySwap(version: VersionMark | undefined, over?: Record<string, number>): Promise<Claim | undefined> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const [other] = await this.others(over);
      if (other) return other;
      if (await this.write('held', { version, over })) return undefined;
    }
    throw offline(this.tools.storage.where, 'it refuses every change of the lease');
  }

  private async takeByClaim(version: VersionMark | undefined, over?: Record<string, number>): Promise<Claim | undefined> {
    const taken = (claims: Claim[]) => claims.find(claim => claim.phase !== 'asking');
    const [holder] = await this.others(over);
    if (holder && holder.phase !== 'asking') return holder;
    await this.write('asking', { version, over });
    const sleep = this.tools.sleep ?? pause;
    for (let waited = 0; ; waited += 25) {
      const others = await this.others(over), first = taken(others) ?? others.find(claim => claim.computer.id < this.tools.me.id);
      if (first) { await this.write('free', { version }); return first; }
      if (!others.length || waited >= STEP_BACK_MS) break;
      await sleep(25);
    }
    await this.write('held', { version, over });
    // Once more: whoever wrote `held` before this one did is seen now.
    const late = taken(await this.others(over));
    if (late) await this.write('free', { version });
    return late;
  }

  /** A sign of life, and the other computers that say they have the profile open as well. */
  async renew(): Promise<Claim[]> {
    const others = await this.others();
    if (this.swaps && this.mine && others.length) return others;
    await this.write(this.mine?.phase === 'review' ? 'review' : 'held');
    return others;
  }

  /** After a browser that ended badly: others see that this computer has something to look at first. */
  async review(): Promise<void> { await this.all(); if (this.mine && this.mine.phase !== 'free') await this.write('review'); }

  /** Over. `version`: what this computer leaves behind; the others wait for it. */
  async release(version: VersionMark | undefined): Promise<void> {
    const claims = await this.all();
    // Somebody passed over this claim where only one can stand: it is theirs now.
    if (this.swaps && claims[0]?.computer.id !== this.tools.me.id) return;
    if (this.mine && this.mine.phase !== 'free') await this.write('free', { version });
  }
}
