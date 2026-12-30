import type { Conversation, Entry } from './parts.js';
import type { Message, ToolSpec } from './types.js';

/**
 * What of a conversation goes to the model, and how much room it takes. Providers keep what they have read and sign what
 * their models thought, both for the exact words that came before. So a conversation only grows at its end, and when it
 * becomes too long it is cut rarely and in one large step.
 */

/** Tokens of a text, about. Letters of the west share one, a Chinese character is nearly one of its own. */
export function weightOf(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x2e80) wide++;
  return (text.length - wide) / 3.6 + wide * 0.85;
}

const LEFT_OUT = '[This result was left out to save room. Call the tool again if you need it.]';
/** A result as it goes to the model for the first time and ever after. What a page has beyond this is asked for in parts. */
export function shortened(text: string, most: number): string {
  if (text.length <= most) return text;
  const end = Math.round(most / 5), start = most - end;
  return `${text.slice(0, start)}\n[… ${text.length - most} characters left out here. Ask for a part of it: a filter, a range, one element. …]\n${text.slice(-end)}`;
}

/** So much of a result is told to whoever sums it up; what was shortened to that once stays as it is. */
const TOLD_CHARS = 1500;
const told = (text: string): string => text.length <= TOLD_CHARS + 200 ? text : shortened(text, TOLD_CHARS);

/** The person's words of the part that was summed up, each as it was. */
const wordsBefore = (entries: readonly Entry[], upTo: number): string[] => entries.slice(0, upTo).flatMap(entry => entry.kind === 'person' && !entry.aside ? [entry.text] : []);

export function messagesOf({ entries, summary, plainBefore, shortBefore }: Pick<Conversation, 'entries' | 'summary' | 'plainBefore' | 'shortBefore'>): Message[] {
  const from = summary?.upTo ?? 0, out: Message[] = [];
  if (summary) out.push({ role: 'person', text: `[The beginning of this conversation, summed up to save room.]\n${summary.text}\n\n[What the person said in it, word for word]\n${wordsBefore(entries, from).map(words => `- ${words}`).join('\n')}` });
  for (let i = from; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.kind === 'answer') { const { raw, ...plain } = entry.answer; out.push(i < plainBefore ? plain : { ...plain, ...raw && { raw } }); }
    else if (entry.kind === 'results') out.push({ role: 'results', results: entry.results.map(({ part: _part, ...result }) => i < shortBefore && result.text.length > LEFT_OUT.length ? { ...result, text: LEFT_OUT } : result) });
    else {
      // Two texts of a person in a row are one message: not every provider takes two.
      const last = out.at(-1);
      if (last?.role === 'person') out[out.length - 1] = { role: 'person', text: `${last.text}\n\n${entry.text}` }; else out.push({ role: 'person', text: entry.text });
    }
  }
  // A model answers a person or a result, never itself.
  if (out.at(-1)?.role === 'assistant' && !(out.at(-1) as { calls: unknown[] }).calls.length) out.push({ role: 'person', text: '[Go on.]' });
  return out;
}

/** Tokens a request takes, about, before the provider has counted. */
export function sizeOf(system: string, tools: readonly ToolSpec[], messages: readonly Message[]): number {
  return weightOf(system) + weightOf(JSON.stringify(tools)) + messages.reduce((sum, message) => sum + 8 + (message.role === 'person' ? weightOf(message.text)
    : message.role === 'results' ? message.results.reduce((all, { text }) => all + 10 + weightOf(text), 0) : weightOf(message.raw ? JSON.stringify(message.raw.body) : message.text + JSON.stringify(message.calls))), 0);
}

/** From here on it is cut, and so much is left after it: far enough apart that a cut is rare. */
export const FULL = 0.78, CUT_TO = 0.45;

/**
 * Leaves out older results until the rest fits, the newest last. Answers go back in their plain form from then on. False
 * when that is not enough and the beginning has to be summed up.
 */
export function cut(one: Conversation, system: string, tools: readonly ToolSpec[], context: number): boolean {
  one.plainBefore = one.entries.length;
  const most = context * CUT_TO / one.weight, lastResults = one.entries.findLastIndex(({ kind }) => kind === 'results');
  // Weighed once, and each result as it goes: this thread serves everybody, and a conversation has hundreds of them.
  let size = sizeOf(system, tools, messagesOf(one));
  // The last results are what the model works with: without them it would ask for them again.
  for (let i = Math.max(one.shortBefore, one.summary?.upTo ?? 0); i < lastResults && size > most; i++) {
    const entry = one.entries[i];
    one.shortBefore = i + 1;
    if (entry.kind !== 'results') continue;
    for (const result of entry.results) {
      if (result.text.length > LEFT_OUT.length) size -= weightOf(result.text) - weightOf(LEFT_OUT);
      // It never goes out again. The whole of it is beside the conversation, and here only what a summary reads is kept.
      result.text = told(result.text);
    }
  }
  return size <= most;
}

/** A page of which less than this is left says nothing any more. */
const LEAST = 100;
/**
 * The newest results, when they alone are more than fits: each gets an even share of what is left, and what a short one
 * does not need goes to the others. Several long pages read at once are no reason to give up.
 */
export function squeeze(one: Conversation, system: string, tools: readonly ToolSpec[], context: number): boolean {
  const at = one.entries.findLastIndex(({ kind }) => kind === 'results'), entry = one.entries[at];
  if (entry?.kind !== 'results' || at < (one.summary?.upTo ?? 0)) return false;
  const rows = entry.results.map(result => ({ result, weight: weightOf(result.text) })).sort((a, b) => a.weight - b.weight);
  let left = context * CUT_TO / one.weight - sizeOf(system, tools, messagesOf(one)) + rows.reduce((sum, { weight }) => sum + weight, 0), others = rows.length;
  if (left < LEAST * others) return false;
  for (const { result, weight } of rows) {
    const share = left / others--;
    // The line that says how much is missing takes some of it.
    if (weight > share) result.text = shortened(result.text, Math.floor(result.text.length * Math.max(0, share - 40) / weight));
    left -= Math.min(weight, share);
  }
  return true;
}

/** Up to where a conversation can be summed up: not through a call and its result, and the last words of the person stay. */
export function summedUpTo({ entries, summary }: Conversation): number {
  const last = entries.findLastIndex(entry => entry.kind === 'person');
  const rounds = entries.map((entry, i) => entry.kind === 'answer' ? i : -1).filter(i => i > (summary?.upTo ?? 0));
  // With a long way since the last words, the way is summed up but for its last steps.
  const recent = rounds.at(-3);
  return recent !== undefined && recent > last ? recent : Math.max(last, summary?.upTo ?? 0);
}

/** What was said and done, as a text of at most so many tokens for whoever sums it up. */
export function transcript(entries: readonly Entry[], tokens: number): string {
  const lines = entries.map(entry => entry.kind === 'person' ? `${entry.aside ? 'Waymark' : 'Person'}: ${entry.text}`
    : entry.kind === 'answer' ? `Assistant: ${entry.answer.text}${entry.answer.calls.map(call => `\n  calls ${call.name} ${JSON.stringify(call.input).slice(0, 600)}`).join('')}`
      : entry.results.map(result => `  ${result.failed ? 'failed' : 'answer'} of ${result.name}: ${told(result.text)}`).join('\n'));
  const all = lines.join('\n'), weight = weightOf(all);
  return weight <= tokens ? all : shortened(all, Math.floor(all.length * tokens / weight));
}
