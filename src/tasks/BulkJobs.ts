import { randomUUID } from 'node:crypto';
import { WaymarkError } from '../errors.js';

/** Why one thing was left as it is. `reason` is what the console looks up in the person's language; `message` says it in English. */
export interface Refusal { reason: string; message?: string }
export class Kept extends Error {
  constructor(readonly reason: string, message?: string) { super(message ?? reason); }
}

/** One act that fits several things. A new one is an entry of the table (src/http/bulkActs.ts) and nothing else. */
export interface BulkAct {
  /** What the act needs besides the things, checked before anything is done; throws on a mistake. */
  options?(raw: Record<string, unknown>): Record<string, unknown>;
  /** Why this thing would be left alone now. Asked for the list a person sees first, and again right before the act. */
  why?(id: string, options: Record<string, unknown>): Refusal | undefined | Promise<Refusal | undefined>;
  /** Does it. What it answers is given to `undo`. */
  run(id: string, options: Record<string, unknown>): unknown;
  undo?(id: string, was: unknown): unknown;
}
export interface BulkKind { nameOf(id: string): string | undefined; acts: Readonly<Record<string, BulkAct>> }

export interface BulkItem extends Partial<Refusal> { id: string; name: string; state: 'waiting' | 'done' | 'kept' }
export interface BulkJob {
  id: string; kind: string; act: string; options: Record<string, unknown>; at: string; endedAt?: string;
  items: BulkItem[];
  /** What was done can be taken back with one more request, until the result is dismissed. */
  canUndo: boolean;
}
type Asked = Array<{ id: string; name?: string }>;

const NAME = 200;
const refusalOf = (error: unknown): Refusal => {
  if (error instanceof Kept) return { reason: error.reason, ...(error.message === error.reason ? {} : { message: error.message }) };
  const message = error instanceof Error ? error.message : String(error);
  return { reason: error instanceof WaymarkError ? String(error.data.reason ?? error.code) : 'failed', message: message.slice(0, 1000) };
};

/**
 * One act on several things (#238). The server works through them, so it finishes when the page is closed or the phone goes
 * to sleep. Each thing is judged when its turn comes, not when it was chosen, and is either done or kept with the reason;
 * one that is kept stops none of the others. The last result of each kind stays until somebody dismisses it or the next
 * one takes its place. It is not kept across a restart; what was done is in the ledger.
 */
export class BulkJobs {
  private readonly jobs = new Map<string, BulkJob>();
  private readonly undoing = new Map<string, { kind: string; act: BulkAct; was: Map<string, unknown> }>();
  private readonly running = new Set<Promise<void>>();
  private stopping = false;

  constructor(private readonly kinds: Readonly<Record<string, BulkKind>>, private readonly changed: () => void = () => undefined) {}

  private actOf(kind: string, act: string): BulkAct {
    const found = Object.hasOwn(this.kinds, kind) ? this.kinds[kind].acts : undefined;
    if (!found) throw new WaymarkError('USAGE', `kind is one of ${Object.keys(this.kinds).join(', ')}.`);
    if (!Object.hasOwn(found, act)) throw new WaymarkError('USAGE', `Acts on ${kind}: ${Object.keys(found).join(', ')}.`);
    return found[act];
  }

  private itemsOf(kind: string, asked: unknown): BulkItem[] {
    const list = Array.isArray(asked) ? asked as Asked : [];
    if (!list.length || !list.every(item => item && typeof item.id === 'string' && item.id && item.id.length <= 200)) throw new WaymarkError('USAGE', 'items is a list of {id, name}.');
    // The name as it was on the page stands in for one that is gone by now: a result names everything that was chosen.
    return [...new Map(list.map(({ id, name }) => [id, { id, name: String(this.kinds[kind].nameOf(id) ?? name ?? id).slice(0, NAME), state: 'waiting' as const }])).values()];
  }

  /** What would be kept if it happened now, and why. Nothing is done. */
  async look(kind: string, act: string, asked: unknown, raw: Record<string, unknown> = {}): Promise<BulkItem[]> {
    const how = this.actOf(kind, act), options = how.options?.(raw) ?? {}, items = this.itemsOf(kind, asked);
    for (const item of items) Object.assign(item, await this.judge(how, item.id, options));
    return items;
  }

  private async judge(act: BulkAct, id: string, options: Record<string, unknown>): Promise<Refusal | undefined> {
    try { return await act.why?.(id, options); } catch (error) { return refusalOf(error); }
  }

  /** Starts and answers at once. */
  start(kind: string, act: string, asked: unknown, raw: Record<string, unknown> = {}): BulkJob {
    const how = this.actOf(kind, act), options = how.options?.(raw) ?? {}, items = this.itemsOf(kind, asked), was = new Map<string, unknown>();
    const job = this.begin({ kind, act, options, items, canUndo: Boolean(how.undo) }, async item => {
      const kept = await this.judge(how, item.id, options);
      if (kept) throw new Kept(kept.reason, kept.message);
      was.set(item.id, await how.run(item.id, options));
    });
    if (how.undo) this.undoing.set(job.id, { kind, act: how, was });
    return job;
  }

  /** Takes back what the job did. What it kept is not touched. */
  undo(id: string): BulkJob {
    const job = this.of(id), back = this.undoing.get(id);
    if (!back || !job.endedAt) throw new WaymarkError('USAGE', back ? 'It is still at work.' : 'This cannot be taken back.');
    const items = job.items.filter(({ state }) => state === 'done').map(({ id: item, name }) => ({ id: item, name, state: 'waiting' as const }));
    return this.begin({ kind: job.kind, act: `undo-${job.act}`, options: {}, items, canUndo: false }, async item => { await back.act.undo!(item.id, back.was.get(item.id)); });
  }

  private begin(fields: Omit<BulkJob, 'id' | 'at'>, each: (item: BulkItem) => Promise<void>): BulkJob {
    const before = [...this.jobs.values()].find(job => job.kind === fields.kind);
    if (before && !before.endedAt) throw new WaymarkError('CONFLICT', 'The last act on these is still at work. Wait until it is done.', { reason: 'bulk-busy', job: before.id });
    if (before) this.dismiss(before.id);
    const job: BulkJob = { id: randomUUID(), at: new Date().toISOString(), ...fields };
    this.jobs.set(job.id, job);
    const work = (async () => {
      for (const item of job.items) {
        try {
          if (this.stopping) throw new Kept('stopped', 'Waymark ended before its turn came.');
          await each(item);
          item.state = 'done';
        } catch (error) { Object.assign(item, { state: 'kept' }, refusalOf(error)); }
      }
      job.endedAt = new Date().toISOString();
      this.changed();
    })();
    this.running.add(work);
    void work.finally(() => this.running.delete(work));
    return job;
  }

  list(): BulkJob[] { return [...this.jobs.values()]; }
  private of(id: string): BulkJob {
    const job = this.jobs.get(id);
    if (!job) throw new WaymarkError('USAGE', 'This result is gone.', { reason: 'bulk-gone' });
    return job;
  }
  dismiss(id: string): void {
    if (!this.of(id).endedAt) throw new WaymarkError('USAGE', 'It is still at work.');
    this.jobs.delete(id);
    this.undoing.delete(id);
  }

  /** The thing at hand is finished; the rest is kept. */
  async stop(): Promise<void> { this.stopping = true; await Promise.allSettled(this.running); }
}
