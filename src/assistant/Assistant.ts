import { createHash } from 'node:crypto';
import { aboutOf, realCall, thingsOf, valueOf } from './about.js';
import { askModel } from './clients/ask.js';
import { helpsFor, ModelError } from './clients/problems.js';
import { cut, CUT_TO, FULL, messagesOf, shortened, sizeOf, squeeze, summedUpTo, transcript, weightOf } from './context.js';
import type { Asks, Conversation, Did, Entry, NewPart, Part, Place, Said, State, Thought } from './parts.js';
import type { Decision, NewAsk, Ports, Ready, Toolbox } from './ports.js';
import { SUM_UP, titleOf } from './prompt.js';
import type { ConversationStore } from './store.js';
import type { Answer, Call, Reason, Stop, ToolSpec, Usage } from './types.js';

/** Growing text goes out this often: a page draws no faster, and each number is a request of it. */
const DRAWN_MS = 80;
/** So much of an answer of a tool is in the part itself; the whole is beside it. */
const SHOWN_CHARS = 4000;
/** The same call with the same answer: the second time over it is told so, and after that the money is saved. */
const TOLD_AFTER = 3;
/** An answer that was cut off for its length goes on so many times. */
const LONGER = 4;

const UNDER_WAY = 'Waymark ended while this ran. It may have been done, in part or whole: look before you do it again.';
const STOPPED = 'The person stopped this while it ran. It may have been done in part: look before you do it again.';

class Stopped extends Error { constructor(readonly why: 'person' | 'end') { super('stopped'); } }
interface Run { stop: AbortController; said: Entry[]; ended: Promise<void> }

/**
 * A conversation at work: the model is asked, its calls are done one after the other, their results go back, until it has
 * nothing left to do, somebody stops it, or only the person can go on. It goes on when nobody looks, and after a restart
 * it knows what was finished. Nothing that was finished is done twice.
 */
export class Assistant {
  private readonly runs = new Map<string, Run>();
  private readonly boxes = new Map<string, Promise<Toolbox>>();
  private ending = false;

  constructor(readonly store: ConversationStore, private readonly ports: Ports) {}

  /** What an ended Waymark left at work. The person says whether it goes on: nobody may be there to see what it does. */
  recover(): Promise<void> {
    return this.store.recover(one => one.state === 'working' || one.parts.some(part => part.kind === 'did' && part.state === 'running'), one => {
      this.settleOpen(one, 'Waymark ended');
      this.trouble(one, new ModelError('RESTARTED', 'Waymark ended in the middle of this. What was finished is kept.'));
    });
  }

  working(id: string): boolean { return this.runs.has(id); }
  running(): number { return this.runs.size; }
  async close(): Promise<void> {
    this.ending = true;
    for (const { stop } of this.runs.values()) stop.abort(new Stopped('end'));
    await Promise.all([...this.runs.values()].map(run => run.ended));
    await Promise.all([...this.boxes.keys()].map(id => this.put(id)));
    await this.store.close();
  }
  /** The tools are given back after each turn; the next one opens them again under the same name. */
  private async put(id: string): Promise<void> {
    const box = this.boxes.get(id);
    this.boxes.delete(id);
    await (await box?.catch(() => undefined))?.close().catch(() => undefined);
  }

  async start(from: { text: string; place?: Place; connection?: string; model?: string }): Promise<Conversation> {
    const ready = this.ports.ready(from.connection ?? null, from.model ?? null);
    const one = await this.store.create({ title: titleOf(from.text), connection: ready?.id ?? from.connection ?? null, model: ready?.model ?? from.model ?? null });
    this.say(one, from.text, from.place);
    return one;
  }

  /** Words of the person. While it works they are taken up at the next step. */
  say(one: Conversation, text: string, place?: Place): number {
    // It asked whether to go on because it had not heard from the person for so long.
    for (const part of this.open(one)) if (part.what === 'money') { part.state = 'allowed'; this.store.touch(one, part); }
    one.turn++;
    this.store.add(one, { kind: 'said', by: 'person', text, ...place && { place }, done: true });
    this.tell(one, { kind: 'person', text: `${this.ports.around(place)}\n\n${text}` });
    this.go(one);
    return one.seq;
  }
  /** Words of Waymark, such as what was decided. */
  private tell(one: Conversation, entry: Entry): void { const run = this.runs.get(one.id); if (run) run.said.push(entry); else one.entries.push(entry); }

  /** Ends the request to the model and the running call. */
  async stop(one: Conversation): Promise<number> {
    const run = this.runs.get(one.id);
    if (run) { run.stop.abort(new Stopped('person')); await run.ended; }
    else if (one.state === 'waiting') { this.settleOpen(one, 'stopped'); this.store.add(one, { kind: 'note', code: 'stopped', values: {} }); this.state(one, 'stopped'); }
    return one.seq;
  }

  /** Goes on from where it was. */
  again(one: Conversation): number { if (!this.runs.has(one.id) && one.entries.length) this.go(one); return one.seq; }

  use(one: Conversation, connection: string | null, model: string | null): void {
    const before = one.model;
    if (one.connection !== connection || before !== model) one.plainBefore = one.entries.length;
    one.connection = connection; one.model = model;
    if (before !== model) this.store.add(one, { kind: 'note', code: 'model-changed', values: { from: before, to: model } }, true);
  }

  // What only the person decides.

  /** A question of Waymark's own that belongs to this conversation: it stands in it until it is decided, here or elsewhere. */
  ask(one: Conversation, ask: NewAsk, call: string | null = this.callOf(one)): Asks {
    const part = this.store.add(one, { kind: 'asks', state: 'open', for: call, ...ask }) as Asks;
    this.state(one, 'waiting');
    return part;
  }
  private callOf(one: Conversation): string | null { const last = one.parts.findLast(part => part.kind === 'did'); return last?.kind === 'did' && last.state === 'running' ? last.id : null; }
  /** Whether something waits that only a decision ends, and no words. */
  asks(one: Conversation): boolean { return this.open(one).some(({ what }) => what !== 'money'); }
  private open(one: Conversation): Asks[] { return one.parts.filter((part): part is Asks => part.kind === 'asks' && part.state === 'open'); }

  /** The person's decision in the conversation. */
  async answer(one: Conversation, id: string, decision: Decision, more: { always?: boolean; values?: Record<string, unknown> } = {}): Promise<Asks | undefined> {
    const part = one.parts.find((item): item is Asks => item.id === id && item.kind === 'asks');
    if (!part || part.state !== 'open') return part;
    if (part.what !== 'money') await this.ports.decide?.(part, decision, more);
    this.decided(one, part, decision === 'allow' ? 'allowed' : 'refused');
    return part;
  }

  /**
   * A decision, wherever it was made. When the call itself was waiting for it, that call goes on and says what came of
   * it. Otherwise the turn had ended, and the model is told and goes on.
   */
  decided(one: Conversation, part: Asks, state: Exclude<Asks['state'], 'open'>, elsewhere = false): void {
    if (part.state !== 'open') return;
    part.state = state;
    this.store.touch(one, part, true);
    if (elsewhere && state === 'allowed') this.store.add(one, { kind: 'note', code: 'allowed-elsewhere', values: { part: part.id } });
    const waits = one.parts.some(item => item.id === part.for && item.kind === 'did' && item.state === 'running');
    if (this.runs.has(one.id) && waits) { if (!this.open(one).length) this.state(one, 'working'); return; }
    if (part.what === 'money') { if (state === 'allowed') this.go(one); else this.rest(one); return; }
    const what = part.title || part.says;
    // What a person did on a page is seen on the page, and not by their saying so.
    const did = part.what === 'help' && state !== 'gone' && (state === 'allowed' ? `[Waymark: the person says that this is done: "${what}". Look at the page to see whether it worked, then go on.]` : `[Waymark: the person did not do this: "${what}". Say what is left without it.]`);
    this.tell(one, { kind: 'person', aside: true, text: did || (state === 'allowed' ? `[Waymark: the person allowed "${what}"${part.request ? ` (${part.request})` : ''}. Go on with it.]`
      : state === 'refused' ? `[Waymark: the person refused "${what}". Do not try the same by another way; say what is left without it.]` : `[Waymark: the question about "${what}" is over without an answer: its time ran out or it was taken back.]`) });
    if (this.runs.has(one.id)) { if (!this.open(one).length) this.state(one, 'working'); } else if (state === 'gone') this.rest(one); else this.go(one);
  }

  // The work itself.

  private state(one: Conversation, state: State): void { if (one.state !== state) { one.state = state; this.store.changed(one, true); } }
  private rest(one: Conversation): void { this.state(one, this.open(one).length ? 'waiting' : 'idle'); }

  private go(one: Conversation): void {
    if (this.runs.has(one.id) || this.ending) return;
    const run: Run = { stop: new AbortController(), said: [], ended: Promise.resolve() };
    this.runs.set(one.id, run);
    this.state(one, 'working');
    const end = () => { this.runs.delete(one.id); delete one.pause; one.entries.push(...run.said.splice(0)); void this.put(one.id); };
    run.ended = this.work(one, run).then(() => { end(); this.rest(one); }, error => {
      // First what was begun, then what was said meanwhile.
      this.settleOpen(one, error instanceof Stopped ? 'stopped' : 'failed');
      end();
      this.broke(one, error);
    }).catch(() => { console.warn('Waymark assistant: failed to save the outcome of a turn.'); });
  }

  private broke(one: Conversation, error: unknown): void {
    if (error instanceof Stopped) {
      if (error.why === 'end') { this.trouble(one, new ModelError('RESTARTED', 'Waymark ended in the middle of this. What was finished is kept.')); return; }
      this.store.add(one, { kind: 'note', code: 'stopped', values: {} });
      this.state(one, 'stopped');
      return;
    }
    this.trouble(one, error instanceof ModelError ? error : new ModelError('ANSWER_BROKEN', error instanceof Error ? error.message : String(error)));
  }
  private trouble(one: Conversation, { reason, message, provider, waitMs }: ModelError): void {
    this.store.add(one, { kind: 'trouble', reason, message, provider, helps: helpsFor(reason, provider), ...waitMs && { until: new Date(Date.now() + waitMs).toISOString() } });
    this.state(one, 'trouble');
  }

  /** Nothing is left growing or running once the work has ended. Words that were cut off are kept, for the person and the model. */
  private settleOpen(one: Conversation, why: string): void {
    for (const part of one.parts) {
      if ((part.kind === 'said' || part.kind === 'thought') && !part.done) {
        part.done = true;
        if (part.kind === 'said' && part.text && one.entries.at(-1)?.kind !== 'answer') one.entries.push({ kind: 'answer', answer: { role: 'assistant', text: part.text, calls: [] } });
      } else if (part.kind === 'did' && part.state === 'running') part.state = 'stopped';
      else if (part.kind === 'asks' && part.state === 'open' && (part.what === 'confirm' || part.what === 'money' || why === 'stopped')) part.state = 'gone';
      else continue;
      this.store.touch(one, part);
    }
  }

  private async work(one: Conversation, run: Run): Promise<void> {
    const { signal } = run.stop, seen = new Map<string, number>();
    let steps = 0, longer = 0, full = 0, empty = 0;
    for (;;) {
      signal.throwIfAborted();
      if (run.said.length) { one.entries.push(...run.said.splice(0)); steps = 0; seen.clear(); }
      const { steps: most } = this.ports.settings();
      if (most && steps >= most) { this.ask(one, { what: 'money', title: '', says: String(steps), request: null, until: null, always: false }, null); return; }
      const ready = this.ports.ready(one.connection, one.model);
      if (!ready) throw one.connection ? new ModelError('CONNECTION_GONE', 'The connection of this conversation was removed.') : new ModelError('NO_CONNECTION', 'No provider is set up for this conversation.');
      const box = await this.box(one), tools = ready.tools === false ? [] : await box.tools(), system = this.ports.system();
      await this.makeRoom(one, ready, system, tools, signal);
      let heard: { answer: Answer; stop: Stop };
      try { heard = await this.hear(one, ready, system, tools, signal); }
      catch (error) {
        if (error instanceof ModelError && error.reason === 'NO_TOOLS' && tools.length && this.ports.refuses?.(ready.id, ready.model)) continue;
        // The provider counts otherwise than expected: once more with less, and only then it is the person's turn.
        if (!(error instanceof ModelError) || error.reason !== 'TOO_LONG' || full++) throw error;
        one.weight = Math.min(4, one.weight * 1.6);
        await this.shorten(one, ready, system, tools, signal);
        continue;
      }
      const { answer, stop } = heard;
      // Each of these is given up when it comes again at once, and not when it has come before in a long turn.
      if (stop !== 'length') longer = 0;
      if (stop !== 'full') full = 0;
      if (answer.text || answer.calls.length) empty = 0;
      if (stop === 'declined') throw new ModelError('DECLINED', `${ready.connection.name} did not answer this.`, { provider: ready.connection.provider });
      if (!answer.text && !answer.calls.length && stop === 'done') {
        if (empty++) throw new ModelError('ANSWER_BROKEN', `${ready.connection.name} answered with nothing.`, { provider: ready.connection.provider });
        one.entries.push({ kind: 'person', aside: true, text: '[Waymark: your answer was empty. Say in a few words what you found or did, or go on.]' });
        continue;
      }
      const silent = !answer.text && !answer.calls.length;
      if (!silent || stop !== 'length') one.entries.push({ kind: 'answer', answer });
      steps++;
      if (answer.calls.length) {
        if (!tools.length) throw new ModelError('NO_TOOLS', 'This connection does not support tools.');
        await this.calls(one, box, answer, stop === 'length', seen, signal);
        continue;
      }
      if (stop === 'full') {
        if (full++) throw new ModelError('TOO_LONG', `${ready.connection.name}: ${ready.model} has no room left for its answer.`, { provider: ready.connection.provider });
        await this.shorten(one, ready, system, tools, signal);
        continue;
      }
      if (stop === 'length' && !run.said.length) {
        // An answer without an end does not count as one: whoever reads it would take the half for the whole.
        if (longer++ >= LONGER) throw new ModelError('ANSWER_BROKEN', `${ready.connection.name}: the answer was cut off for its length, ${longer} times in a row.`, { provider: ready.connection.provider });
        one.entries.push({ kind: 'person', aside: true, text: silent ? '[Waymark: you reached your longest answer before you had said or done anything. Think less and go on.]' : '[Waymark: your answer was cut off for its length. Go on exactly where it ended.]' });
        continue;
      }
      if (stop !== 'again' && !run.said.length) return;
    }
  }

  private box(one: Conversation): Promise<Toolbox> {
    let box = this.boxes.get(one.id);
    if (!box) { this.boxes.set(one.id, box = this.ports.toolbox(one)); box.catch(() => { if (this.boxes.get(one.id) === box) this.boxes.delete(one.id); }); }
    return box;
  }

  /** One answer of the model, drawn as it grows. */
  private async hear(one: Conversation, ready: Ready, system: string, tools: ToolSpec[], signal: AbortSignal): Promise<{ answer: Answer; stop: Stop }> {
    const mark = createHash('sha256').update(system).update(JSON.stringify(tools)).digest('base64url').slice(0, 16);
    if (one.tools !== mark) { if (one.tools) one.plainBefore = one.entries.length; one.tools = mark; }
    const messages = messagesOf(one), size = sizeOf(system, tools, messages);
    let words: Said | undefined, thought: Thought | undefined, drawn = 0;
    const grow = (part: Said | Thought, text: string) => {
      part.text += text;
      if (Date.now() - drawn >= DRAWN_MS) { drawn = Date.now(); this.store.touch(one, part); }
    };
    const done = (part?: Said | Thought) => { if (part && !part.done) { part.done = true; part.text = part.text.trimEnd(); this.store.touch(one, part); } };
    for await (const event of askModel({ connection: ready.connection, model: ready.model, system, tools, messages, signal, ...ready.most && { longest: ready.most } }, this.ports.fetch, this.ports.patience)) {
      if (event.type === 'pause') { one.pause = { reason: event.reason, until: new Date(event.until).toISOString() }; this.store.changed(one); continue; }
      if (one.pause) { delete one.pause; this.store.changed(one); }
      if (event.type === 'text') { done(thought); grow(words ??= this.store.add(one, { kind: 'said', by: 'assistant', text: '', done: false }) as Said, event.text); }
      else if (event.type === 'thought') grow(thought ??= this.store.add(one, { kind: 'thought', text: '', done: false }) as Thought, event.text);
      else if (event.type === 'restart') for (const part of [words, thought]) { if (part) { part.text = ''; this.store.touch(one, part); } }
      else {
        done(thought); done(words);
        this.count(one, ready, size, event.usage, event.answer);
        return { answer: event.answer, stop: event.stop };
      }
    }
    throw new ModelError('ANSWER_BROKEN', `${ready.connection.name}: the answer had no end`, { provider: ready.connection.provider });
  }

  private count(one: Conversation, ready: Ready, size: number, usage: Usage | undefined, answer: Answer): void {
    const input = usage?.input || Math.round(size * one.weight), output = usage?.output || Math.round(weightOf(answer.text + JSON.stringify(answer.calls)));
    if (usage && usage.input > 500) one.weight = Math.min(4, Math.max(0.3, usage.input / size));
    one.usage = { input: one.usage.input + input, output: one.usage.output + output, calls: one.usage.calls + 1, cost: usage?.cost === undefined ? one.usage.cost : (one.usage.cost ?? 0) + usage.cost };
    one.room = Math.min(1, Math.round((input + output) / this.contextOf(ready) * 1000) / 1000);
    this.store.changed(one);
  }
  private contextOf(ready: Ready): number { return ready.context ?? this.ports.settings().contextTokens; }

  /** The calls of one answer, one after the other. What is under way is on disk before it begins. */
  private async calls(one: Conversation, box: Toolbox, answer: Answer, cutOff: boolean, seen: Map<string, number>, signal: AbortSignal): Promise<void> {
    const entry: Extract<Entry, { kind: 'results' }> = { kind: 'results', results: [] };
    one.entries.push(entry);
    for (const call of answer.calls) {
      signal.throwIfAborted();
      const { tool, input } = realCall(call.name, call.input), action = typeof input.action === 'string' ? input.action : null;
      const part = this.store.add(one, { kind: 'did', tool, action, state: 'running', ms: null, about: aboutOf(tool, input), input, output: '', whole: true, things: thingsOf(tool, input, undefined) }) as Did;
      const result = { id: call.id, name: call.name, part: part.id, text: UNDER_WAY, failed: true };
      entry.results.push(result);
      // No durable intent, no side effect. Recovery must never mistake an interrupted write for work not begun.
      await this.store.save(one);
      signal.throwIfAborted();
      const text = await this.call(one, box, call, cutOff, part, input, signal).catch((error: unknown) => { if (error instanceof Stopped) result.text = error.why === 'person' ? STOPPED : UNDER_WAY; throw error; });
      const key = createHash('sha256').update(`${call.name} ${JSON.stringify(call.input)} ${text.replace(/nonce=[\w-]+/g, '')}`).digest('base64url'), times = (seen.get(key) ?? 0) + 1;
      seen.set(key, times);
      result.text = shortened(text, this.ports.settings().resultChars) + (times >= TOLD_AFTER ? `\n[Waymark: this is time ${times} of the same call with the same answer. Do something else, or tell the person what is in the way.]` : '');
      result.failed = part.state !== 'done';
      if (times >= (this.ports.settings().repeats ?? TOLD_AFTER * 2)) throw new ModelError('WENT_ROUND', `The same call with the same answer, ${times} times: ${tool}${action ? ` ${action}` : ''}.`);
    }
  }

  private async call(one: Conversation, box: Toolbox, call: Call, cutOff: boolean, part: Did, input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const began = performance.now();
    let text: string, failed = true;
    if (call.broken !== undefined) text = `${cutOff ? 'Your answer reached its longest length in the middle of this call, so nothing was done. Send the call again with less in it, or in several steps.' : 'The arguments of this call are no valid JSON, so nothing was done. Send the call again.'} What came: ${call.broken.slice(0, 300)}`;
    else if (this.ports.scrub && this.ports.scrub(JSON.stringify(call.input)) !== JSON.stringify(call.input)) text = 'Waymark refused a secret in a tool call.';
    else {
      const outcome = await box.call(call.name, call.input, signal).catch((error: unknown) => { signal.throwIfAborted(); return { text: error instanceof Error ? error.message : String(error), failed: true }; });
      signal.throwIfAborted();
      ({ text, failed = false } = outcome);
    }
    text = this.ports.scrub?.(text) ?? text;
    const value = valueOf(text) as { error?: unknown; code?: string; reason?: string; ok?: boolean; completed?: number; haltedReason?: string; steps?: { ok?: boolean; error?: unknown; code?: string }[] } | undefined;
    // Several steps in one call come back as an answer that says how far it came, also when none of them was done.
    failed ||= value?.ok === false && [value.completed, value.error, value.haltedReason].some(said => said !== undefined);
    const step = failed && Array.isArray(value?.steps) ? value.steps.findLast(one => one?.ok === false) : undefined;
    const refused = failed && ['ACTION_DENIED', 'CONFIRM_DENIED', 'ACCESS_DENIED', 'USER_ABORTED'].includes(String(value?.code));
    Object.assign(part, {
      state: refused ? 'refused' : failed ? 'failed' : 'done', ms: Math.round(performance.now() - began), about: { ...part.about, ...aboutOf(part.tool, input, value) }, things: thingsOf(part.tool, input, value),
      output: text.slice(0, SHOWN_CHARS), whole: text.length <= SHOWN_CHARS,
      ...failed && { error: { ...(value?.code ?? step?.code) && { code: value?.code ?? step?.code }, ...value?.reason && { reason: value.reason }, message: String(value?.error ?? step?.error ?? value?.haltedReason ?? text).slice(0, 1000) } }
    } satisfies Partial<Did>);
    this.store.touch(one, part);
    await this.store.keep(one.id, part.id, { input, output: text });
    if (!failed) for (const ask of this.ports.waiting?.(value, one) ?? []) { this.store.add(one, { kind: 'asks', state: 'open', for: part.id, ...ask } satisfies NewPart); }
    return text;
  }

  // Room.

  private async makeRoom(one: Conversation, ready: Ready, system: string, tools: ToolSpec[], signal: AbortSignal): Promise<void> {
    if (this.full(one, ready, system, tools)) await this.shorten(one, ready, system, tools, signal);
  }
  private full(one: Conversation, ready: Ready, system: string, tools: ToolSpec[]): boolean { return sizeOf(system, tools, messagesOf(one)) * one.weight > this.contextOf(ready) * FULL; }
  private async shorten(one: Conversation, ready: Ready, system: string, tools: ToolSpec[], signal: AbortSignal): Promise<void> {
    const context = this.contextOf(ready), { name, provider } = ready.connection;
    if (cut(one, system, tools, context)) return;
    const upTo = summedUpTo(one), older = upTo > (one.summary?.upTo ?? 0);
    if (older) await this.sumUp(one, ready, upTo, signal);
    // Tight, and it fits.
    if (older && !this.full(one, ready, system, tools) || squeeze(one, system, tools, context) || !this.full(one, ready, system, tools)) return;
    const fixed = sizeOf(system, tools, []) * one.weight;
    // A new conversation helps when this one is long, and not when the model has no room for any.
    throw fixed > context * CUT_TO ? new ModelError('TOO_SMALL', `${name}: ${ready.model} reads ${context} tokens at once, and the tools of Waymark alone take about ${Math.round(fixed)}.`, { provider })
      : new ModelError('TOO_LONG', `${name}: this conversation no longer fits into what ${ready.model} reads at once.`, { provider });
  }
  private async sumUp(one: Conversation, ready: Ready, upTo: number, signal: AbortSignal): Promise<void> {
    const before = one.summary, text = transcript(one.entries.slice(before?.upTo ?? 0, upTo), this.contextOf(ready) / 3 / one.weight), signalled = { connection: ready.connection, model: ready.model, system: SUM_UP, tools: [], signal };
    let summary = '';
    for await (const event of askModel({ ...signalled, messages: [{ role: 'person', text: `${before ? `What was summed up before:\n${before.text}\n\n` : ''}${text}` }] }, this.ports.fetch, this.ports.patience)) {
      if (event.type === 'end') { summary = event.answer.text; this.count(one, ready, weightOf(text), event.usage, event.answer); }
    }
    if (!summary.trim()) throw new ModelError('TOO_LONG', `${ready.connection.name}: the beginning of this conversation could not be summed up.`, { provider: ready.connection.provider });
    one.summary = { text: summary.trim(), upTo };
    one.plainBefore = one.entries.length;
    this.store.add(one, { kind: 'note', code: 'summed-up', values: { upTo } });
  }
}
export type { Part, Reason };
