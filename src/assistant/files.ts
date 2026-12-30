import { open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile, settleWrites } from '../core/atomicWrite.js';
import type { Conversation, Entry, Part } from './parts.js';

/**
 * A conversation on the disk: `conversation.json` is all of it, and `changes.jsonl` beside it what came since. A long one
 * has megabytes and one step of it kilobytes, so a step adds a line, and all of it is written again only when nobody is at
 * work on it, some at a time: one thread serves everybody. `said.json` has the words alone, for the search.
 *
 * The first line of the changes names the number (`seq`) of the conversation they belong to. Changes of another one are
 * over: also when an earlier Waymark, which knows nothing of them, has gone on with the conversation in between.
 */

type Head = Omit<Conversation, 'parts' | 'entries'>;
interface Change { head: Head; parts: Part[]; entries: [number, Entry][] }
/** What the disk has of a conversation. */
interface Kept {
  /** Number of the whole one, and its size. */
  base: number; bytes: number;
  /** Size of the changes; 0 when there are none that belong to it. */
  added: number;
  /** The last number that is written, the last head, and what each result was then: a result is filled in, and cut later. */
  seq: number; head: string; results: (readonly unknown[])[];
  /** Before this entry an answer lost a secret on its way to the disk: it is no longer word for word what the model sent, its provider would refuse it, and it goes back in the plain form. */
  plainBefore: number;
  /** Its last line has no end: nothing may follow it. */
  torn?: true;
  /** More than where a person has read to. */
  grown?: true;
}
export interface Saved { seq: number; atWork: boolean }

/** Changes up to this size are never worth writing all of it again. */
const FEW_BYTES = 1024 * 1024;
/** So long this thread writes a conversation before others get their turn. */
const TURN_MS = 6;

const resultsIn = (entry: Entry): readonly unknown[] => entry.kind === 'results' ? entry.results.flatMap(({ text, failed }) => [text, failed]) : [];
const same = (a: readonly unknown[] | undefined, b: readonly unknown[]): boolean => a?.length === b.length && a.every((one, i) => one === b[i]);
export const atWork = ({ state }: Pick<Conversation, 'state'>): boolean => state === 'working' || state === 'waiting';

export class ConversationFiles {
  private readonly kept = new WeakMap<Conversation, Kept>();
  /** One write of a conversation after the other. */
  private readonly queue = new WeakMap<Conversation, Promise<unknown>>();
  /** For which number the words alone are written. */
  private readonly saidOf = new WeakMap<Conversation, number>();

  /** `scrub` takes the secrets out that this process has seen. */
  constructor(private readonly root: string, private readonly scrub: (text: string) => string) {}
  folder(id: string): string { return join(this.root, id); }
  private file(id: string, name: 'conversation.json' | 'changes.jsonl' | 'said.json'): string { return join(this.root, id, name); }
  private replace(path: string, data: string | readonly string[]): Promise<void> { return atomicWriteFile(path, data, { mode: 0o600 }); }
  private async append(path: string, text: string, first: boolean): Promise<void> {
    const file = await open(path, first ? 'w' : 'a', 0o600);
    try { await file.writeFile(text); await file.sync(); } finally { await file.close(); }
  }
  private async drop(path: string): Promise<void> { await unlink(path).catch(() => undefined); }

  async read(id: string): Promise<Conversation | undefined> {
    const whole = () => readFile(this.file(id, 'conversation.json'), 'utf8').then(text => ({ text, one: JSON.parse(text) as Conversation }));
    // Ended between the two renames of a write, Waymark leaves the conversation beside its place.
    const found = await whole().catch(async () => { settleWrites(this.folder(id)); return await whole(); }).catch(() => undefined);
    if (!found) return undefined;
    let { one } = found;
    const { seq: base } = one, lines = (await readFile(this.file(id, 'changes.jsonl'), 'utf8').catch(() => '')).split('\n'), last = lines.pop();
    const parsed = lines.map(line => { try { return JSON.parse(line) as Change & { base?: number }; } catch { return undefined; } }), mine = parsed[0]?.base === base, broken = parsed.indexOf(undefined);
    if (mine) {
      const at = new Map(one.parts.map((part, i) => [part.id, i]));
      for (const change of parsed.slice(1, broken < 0 ? undefined : broken) as Change[]) {
        one = { ...change.head, parts: one.parts, entries: one.entries };
        for (const part of change.parts) { const i = at.get(part.id); if (i === undefined) at.set(part.id, one.parts.push(part) - 1); else one.parts[i] = part; }
        for (const [i, entry] of change.entries) one.entries[i] = entry;
      }
    }
    this.kept.set(one, { base, bytes: found.text.length, added: mine ? lines.reduce((sum, line) => sum + line.length, 0) : 0, ...mine && { grown: true }, seq: one.seq, head: '', results: one.entries.map(resultsIn), plainBefore: one.plainBefore, ...mine && (last || broken >= 0) && { torn: true } });
    return one;
  }

  /** Everything up to now is on the disk when this ends. */
  save(one: Conversation): Promise<Saved> { return this.next(one, () => this.write(one, false)); }
  /** Writes all of it in one file again, if there is anything beside it. Values that were found to be secrets since then are taken out of it as well. */
  gather(one: Conversation): Promise<Saved> { return this.next(one, () => this.write(one, Boolean(this.kept.get(one)?.grown))); }
  private next<T>(one: Conversation, work: () => Promise<T>): Promise<T> {
    const done = (this.queue.get(one) ?? Promise.resolve()).then(work, work);
    this.queue.set(one, done.catch(() => undefined));
    return done;
  }

  private async write(one: Conversation, all: boolean): Promise<Saved> {
    const kept = this.kept.get(one), saved = { seq: one.seq, atWork: atWork(one) };
    if (!kept || all || kept.torn || kept.added > Math.max(FEW_BYTES, kept.bytes)) { await this.writeAll(one); return saved; }
    const { parts, entries, ...head } = one, text = JSON.stringify(head);
    const results = entries.map(resultsIn), change = { parts: parts.filter(({ seq }) => seq > kept.seq), entries: entries.flatMap((entry, i): [number, Entry][] => same(kept.results[i], results[i]) ? [] : [[i, entry]]) };
    if (text === kept.head && !change.parts.length && !change.entries.length) return saved;
    const body = JSON.stringify(change), clean = this.scrub(body);
    if (clean !== body) kept.plainBefore = entries.length;
    const line = `{"head":${this.scrub(JSON.stringify({ ...head, plainBefore: Math.max(head.plainBefore, kept.plainBefore) }))},${clean.slice(1)}`;
    const first = !kept.added, added = `${first ? `${JSON.stringify({ base: kept.base })}\n` : ''}${line}\n`;
    try { await this.append(this.file(one.id, 'changes.jsonl'), added, first); } catch (error) { kept.torn = true; throw error; }
    Object.assign(kept, { added: kept.added + added.length, seq: saved.seq, head: text, results, ...(change.parts.length || change.entries.length) && { grown: true } });
    return saved;
  }

  /** As it is now, whatever happens to it while it is written. */
  private async writeAll(one: Conversation): Promise<void> {
    const { parts, entries, ...head } = one, results = entries.map(resultsIn);
    const items = [parts.map(part => ({ ...part })), entries.map(entry => entry.kind === 'results' ? { ...entry, results: entry.results.map(result => ({ ...result })) } : entry)];
    const out: string[] = ['{"parts":['];
    let now = '', changed = false, since = performance.now();
    for (const [i, list] of items.entries()) {
      if (i) now += '],"entries":[';
      for (const [at, item] of list.entries()) {
        const text = JSON.stringify(item), clean = this.scrub(text);
        changed ||= clean !== text;
        now += at ? `,${clean}` : clean;
        if (performance.now() - since > TURN_MS) { out.push(now); now = ''; await new Promise(resolve => setImmediate(resolve)); since = performance.now(); }
      }
    }
    const text = JSON.stringify(head), plainBefore = changed || this.scrub(text) !== text ? entries.length : head.plainBefore;
    out.push(`${now}],${this.scrub(JSON.stringify({ ...head, plainBefore })).slice(1)}`);
    await this.replace(this.file(one.id, 'conversation.json'), out);
    this.kept.set(one, { base: head.seq, bytes: out.reduce((sum, piece) => sum + piece.length, 0), added: 0, seq: head.seq, head: text, results, plainBefore });
    await this.drop(this.file(one.id, 'changes.jsonl'));
  }

  /** The words alone, once nobody is at work: a search reads nothing else. They count for the conversation with this number. */
  async saveSaid(one: Conversation): Promise<void> {
    const { id, seq, parts } = one;
    if (this.saidOf.get(one) === seq) return;
    this.saidOf.set(one, seq);
    await this.replace(this.file(id, 'said.json'), this.scrub(JSON.stringify({ seq, said: parts.flatMap(part => part.kind === 'said' && part.text ? [part.text] : []) })));
  }
  async said(id: string, seq: number): Promise<string[] | undefined> {
    try { const { seq: of, said } = JSON.parse(await readFile(this.file(id, 'said.json'), 'utf8')) as { seq: number; said: string[] }; return of === seq ? said : undefined; } catch { return undefined; }
  }
}
