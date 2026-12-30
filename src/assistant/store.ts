import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from '../core/atomicWrite.js';
import { eachInTurn, inventory, removeTree } from '../core/files.js';
import { atWork, ConversationFiles } from './files.js';
import { rowOf, type Conversation, type NewPart, type Part, type Row } from './parts.js';

/**
 * Conversations as files: a folder for each, with the conversation (files.ts) and, beside it, one file for each call with
 * all that went in and came out. A list of them stands beside the folders and is made again when it is missing.
 */

const DAY_MS = 86_400_000;
/** What was thrown away comes back within this time, like removed automations. */
const DELETED_DAYS = 30;
/** Growing text is written this often: a loss of power costs two seconds of an answer and nothing that was done. */
const SAVE_MS = 2000;
/** Those that were looked at last stay read; the others are read again. */
const READ_AT_ONCE = 24;
const PAGE = 30;
/** Nobody has said a word for so long: what a turn has added is put into one file. */
const REST_MS = 5000;
/** So many are looked through at once, the newest first. */
const SEARCHED_AT_ONCE = 32;
const ID = /^c_[0-9a-f]{12}$/, PART = /^p\d+$/;

export interface StoreOptions {
  /** Takes the secrets this process has seen out of what is written. */
  scrub(text: string): string;
  /** Days without a word after which a conversation is removed; 0 keeps them. */
  keepDays(): number;
  now?(): number;
}
/** `whole` of a call: everything, also what the page and the model saw only the beginning of. */
export interface WholeCall { input: unknown; output: string }

/** `begun`: its file may say that it is at work. */
type Listed = Row & { deletedAt?: string; begun?: true };

export class ConversationStore extends EventEmitter<{ change: [Conversation] }> {
  private readonly read = new Map<string, Conversation>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly resting = new Map<string, NodeJS.Timeout>();
  private readonly writes = new Set<Promise<void>>();
  /** Those that may be at work, each with the writing of the list that says so. */
  private readonly begun = new Map<string, Promise<void>>();
  /** How many writes of a conversation are under way: what is on the disk is older than what is here. */
  private readonly saving = new Map<string, number>();
  /** Which run of Waymark counts the changes. An end without a goodbye takes back up to two seconds of them, and then a number stands for something else. */
  readonly epoch = randomBytes(6).toString('hex');
  private rows?: Map<string, Listed>;
  private readonly files: ConversationFiles;
  /** The next writing of the list, until it has begun: all who ask before that are served by it. */
  private listing?: Promise<void>;
  private loading?: Promise<Map<string, Listed>>;
  private readonly now: () => number;

  constructor(private readonly root: string, private readonly options: StoreOptions) {
    super();
    this.setMaxListeners(0);
    this.now = options.now ?? Date.now;
    this.files = new ConversationFiles(root, text => options.scrub(text));
  }

  private folder(id: string): string { return this.files.folder(id); }

  /** The list, from its file or from the conversations themselves. Those an ended Waymark left at work are told by `recover`. */
  private async list(): Promise<Map<string, Listed>> {
    return this.rows ?? await (this.loading ??= (async () => {
      const rows = new Map<string, Listed>();
      const folders = existsSync(this.root) ? (await readdir(this.root)).filter(name => ID.test(name)) : [];
      try { for (const row of JSON.parse(await readFile(join(this.root, 'index.json'), 'utf8')) as Listed[]) if (folders.includes(row.id)) rows.set(row.id, row); } catch { /* made again below */ }
      const missing = folders.filter(id => !rows.has(id));
      await eachInTurn(missing, async id => { const one = await this.files.read(id); if (one) rows.set(id, this.listed(one)); });
      this.rows = rows;
      // What a start has made again the next one finds.
      if (missing.length) void this.saveList();
      return rows;
    })());
  }
  private listed(one: Conversation): Listed { return { ...rowOf(one), ...one.deletedAt && { deletedAt: one.deletedAt } }; }
  private write(path: string, text: string): Promise<void> { return this.track(atomicWriteFile(path, text, { mode: 0o600 })); }
  private track(work: Promise<void>): Promise<void> {
    this.writes.add(work);
    const done = () => this.writes.delete(work);
    void work.then(done, done);
    return work;
  }
  private saveList(): Promise<void> {
    return this.listing ??= Promise.resolve().then(async () => {
      this.listing = undefined;
      if (this.rows) await this.write(join(this.root, 'index.json'), this.options.scrub(JSON.stringify([...this.rows.values()].map(row => this.begun.has(row.id) ? { ...row, begun: true } : row)))).catch(() => undefined);
    });
  }

  /** Those that were in the middle of something when Waymark ended, each changed by `restart`. */
  async recover(middle: (one: Conversation) => boolean, restart: (one: Conversation) => void): Promise<void> {
    const rows = await this.list();
    for (const row of [...rows.values()]) if (row.begun || atWork(row)) {
      const one = await this.open(row.id, true);
      if (!one) { rows.delete(row.id); continue; }
      this.begun.set(row.id, Promise.resolve());
      if (!one.deletedAt && middle(one)) { restart(one); this.changed(one, true); } else await this.save(one).catch(() => undefined);
    }
    await this.tidy();
  }

  /** Removes what is over its time. One that waits for the person is not over, however long that takes. */
  async tidy(): Promise<void> {
    const keep = this.options.keepDays(), old = (since: string, days: number) => this.now() - Date.parse(since) > days * DAY_MS;
    await this.erase([...(await this.list()).values()].filter(row => row.deletedAt ? old(row.deletedAt, DELETED_DAYS) : keep > 0 && !atWork(row) && old(row.updatedAt, keep)).map(({ id }) => id));
  }
  /** Removes those without a word since `before` (ms) for good, or only counts them. */
  async clear(before: number, preview = false): Promise<{ count: number; bytes: number }> {
    const gone = [...(await this.list()).values()].filter(row => !row.deletedAt && !atWork(row) && Date.parse(row.updatedAt) < before).map(({ id }) => id);
    let bytes = 0;
    for (const id of gone) bytes += (await inventory(this.folder(id))).reduce((sum, file) => sum + file.bytes, 0);
    if (!preview) await this.erase(gone);
    return { count: gone.length, bytes };
  }
  private async erase(gone: string[]): Promise<void> {
    if (!gone.length) return;
    for (const id of gone) { this.forget(id); this.rows!.delete(id); }
    void this.saveList();
    await removeTree(gone.map(id => this.folder(id)));
  }

  /** Newest first, a page at a time. `q` looks through titles and what was said, until `signal` says that nobody waits for it. */
  async find({ q, before }: { q?: string; before?: string } = {}, signal?: AbortSignal): Promise<{ conversations: Row[]; nextBefore?: string }> {
    const rows = [...(await this.list()).values()].filter(row => !row.deletedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const mark = (row: Row) => `${row.updatedAt} ${row.id}`;
    const words = q?.trim().toLowerCase(), found: Row[] = [], from = before ? rows.findIndex(row => mark(row) < before) : 0;
    for (let at = from < 0 ? rows.length : from; at < rows.length && found.length <= PAGE; at += SEARCHED_AT_ONCE) {
      signal?.throwIfAborted();
      const some = rows.slice(at, at + SEARCHED_AT_ONCE), fits = words ? await Promise.all(some.map(row => row.title.toLowerCase().includes(words) || this.says(row, words))) : [];
      found.push(...some.filter((_row, i) => fits[i] ?? true).map(({ deletedAt: _deleted, begun: _begun, ...row }) => row));
    }
    return found.length > PAGE ? { conversations: found.slice(0, PAGE), nextBefore: mark(found[PAGE - 1]) } : { conversations: found };
  }
  private async says({ id, seq }: Row, words: string): Promise<boolean> {
    const read = this.read.get(id), within = (texts: readonly string[]) => texts.some(text => text.toLowerCase().includes(words));
    if (read) return within(read.parts.flatMap(part => part.kind === 'said' ? [part.text] : []));
    const said = await this.files.said(id, seq);
    if (said) return within(said);
    // One of an earlier Waymark, or one that was at work when it ended. The next search finds its words alone.
    const one = await this.files.read(id);
    if (!one) return false;
    if (!this.read.has(id) && !atWork(one)) { if (this.rows!.has(id)) this.rows!.set(id, this.listed(one)); await this.files.saveSaid(one).catch(() => undefined); }
    return within(one.parts.flatMap(part => part.kind === 'said' ? [part.text] : []));
  }

  active(): Conversation[] { return [...this.read.values()].filter(one => !one.deletedAt && atWork(one)); }
  seen(one: Conversation): void {
    if (one.seen === one.seq) return;
    one.seen = one.seq;
    this.rows?.set(one.id, this.listed(one));
    if (!this.timers.has(one.id)) this.timers.set(one.id, setTimeout(() => { void this.save(one).catch(() => undefined); }, SAVE_MS).unref());
  }

  async open(id: string, deleted = false): Promise<Conversation | undefined> {
    if (!ID.test(id)) return undefined;
    let one = this.read.get(id);
    if (!one) {
      const read = await this.files.read(id);
      if (!read) return undefined;
      one = this.read.get(id) ?? read;
    }
    this.remember(one);
    return one.deletedAt && !deleted ? undefined : one;
  }
  private remember(one: Conversation): void {
    this.read.delete(one.id);
    this.read.set(one.id, one);
    for (const [id, old] of this.read) if (id !== one.id && this.read.size > READ_AT_ONCE && !atWork(old) && !this.timers.has(id) && !this.resting.has(id) && !this.saving.has(id)) this.read.delete(id);
  }
  private forget(id: string): void { for (const timers of [this.timers, this.resting]) { clearTimeout(timers.get(id)); timers.delete(id); } this.read.delete(id); }

  async create(from: Pick<Conversation, 'title' | 'connection' | 'model'>): Promise<Conversation> {
    await this.list();
    const at = new Date(this.now()).toISOString();
    const one: Conversation = {
      ...from, id: `c_${randomBytes(6).toString('hex')}`, state: 'idle', createdAt: at, updatedAt: at, seq: 0, seen: 0, turn: 0, usage: { input: 0, output: 0, calls: 0, cost: null }, room: 0,
      parts: [], entries: [], plainBefore: 0, shortBefore: 0, weight: 1
    };
    this.remember(one);
    return one;
  }

  /** Every change of a conversation goes through here: it gets the next number, whoever waits hears of it, and it is written. */
  changed(one: Conversation, now = false): number {
    one.seq++;
    one.updatedAt = new Date(this.now()).toISOString();
    this.rows?.set(one.id, this.listed(one));
    if (now) { void this.save(one).catch(() => undefined); }
    else if (!this.timers.has(one.id)) this.timers.set(one.id, setTimeout(() => { void this.save(one).catch(() => undefined); }, SAVE_MS).unref());
    this.emit('change', one);
    return one.seq;
  }
  add(one: Conversation, part: NewPart, now = false): Part {
    const added = { id: `p${one.parts.length + 1}`, turn: one.turn, at: new Date(this.now()).toISOString(), ...part, seq: 0 } as Part;
    one.parts.push(added);
    this.touch(one, added, now);
    return added;
  }
  touch(one: Conversation, part: Part, now = false): void { part.seq = one.seq + 1; this.changed(one, now); }

  /** Written with what is a secret taken out: what is new since the last time, or all of it. */
  save(one: Conversation): Promise<void> {
    for (const timers of [this.timers, this.resting]) { clearTimeout(timers.get(one.id)); timers.delete(one.id); }
    this.saving.set(one.id, (this.saving.get(one.id) ?? 0) + 1);
    const settled = () => { const left = this.saving.get(one.id)! - 1; if (left) this.saving.set(one.id, left); else this.saving.delete(one.id); };
    return this.track(this.put(one).finally(settled));
  }
  private async put(one: Conversation): Promise<void> {
    (await this.list()).set(one.id, this.listed(one));
    // The list says who may be at work before the file does, and takes it back after it: what an end in between leaves is found.
    if (atWork(one)) {
      if (!this.begun.has(one.id)) { this.begun.set(one.id, Promise.resolve()); this.begun.set(one.id, this.saveList()); }
      await this.begun.get(one.id);
    }
    else void this.saveList();
    const { seq, atWork: worked } = await this.files.save(one);
    if (worked || seq !== one.seq) return;
    if (this.begun.delete(one.id)) void this.saveList();
    void this.track(this.files.saveSaid(one)).catch(() => undefined);
    this.resting.set(one.id, setTimeout(() => { this.resting.delete(one.id); void this.track(this.files.gather(one).then(() => undefined)).catch(() => undefined); }, REST_MS).unref());
  }
  /** At the end of Waymark: nothing waits for its time, and what was read is in one file each. */
  async close(): Promise<void> {
    await Promise.all([...this.timers.keys()].map(id => this.save(this.read.get(id)!).catch(() => undefined)));
    await Promise.all([...this.read.values()].map(one => this.track(this.files.gather(one).then(() => undefined)).catch(() => undefined)));
    for (const timer of this.resting.values()) clearTimeout(timer);
    this.resting.clear();
    while (this.writes.size || this.listing) await Promise.allSettled([...this.writes, this.listing]);
  }

  async keep(id: string, part: string, call: WholeCall): Promise<void> { await this.write(join(this.folder(id), `${part}.json`), this.options.scrub(JSON.stringify(call))); }
  async whole(id: string, part: string): Promise<WholeCall | undefined> {
    if (!ID.test(id) || !PART.test(part)) return undefined;
    try { return JSON.parse(await readFile(join(this.folder(id), `${part}.json`), 'utf8')) as WholeCall; } catch { return undefined; }
  }

  async remove(id: string): Promise<{ restore: string; until: string } | undefined> {
    const one = await this.open(id);
    if (!one) return undefined;
    one.deletedAt = new Date(this.now()).toISOString();
    this.changed(one, true);
    return { restore: `/api/assistant/conversations/${id}/restore`, until: new Date(this.now() + DELETED_DAYS * DAY_MS).toISOString() };
  }
  async restore(id: string): Promise<Conversation | undefined> {
    const one = await this.open(id, true);
    if (!one?.deletedAt) return one;
    delete one.deletedAt;
    this.changed(one, true);
    return one;
  }
}
