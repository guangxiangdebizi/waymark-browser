import type { Connection } from '../types.js';
import { ModelError } from './problems.js';

/** One thing a provider sent: the data of an event, with its name if it had one. */
export interface Sent { event?: string; data: string }

/** An answer that is not streamed is read whole; no answer of a model is longer. */
const LONGEST = 32 * 1024 * 1024;

/** Waits for one thing, but not for ever and not after a stop. */
export function within<T>(wait: Promise<T>, ms: number, signal: AbortSignal, late: () => Error): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason as Error); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); reject(late()); }, ms);
    if (signal.aborted) { wait.catch(() => undefined); return stop(); }
    signal.addEventListener('abort', stop, { once: true });
    wait.then(resolve, reject).finally(() => { clearTimeout(timer); signal.removeEventListener('abort', stop); });
  });
}

/**
 * Server-sent events as they are really sent: any line ending, a character cut in two, lines that only keep the
 * connection alive, and servers that answer with one piece of JSON although a stream was asked for. A line that says
 * nothing at all for `silenceMs` is given up, because a dead connection looks exactly like a model that thinks.
 */
export async function* sentBy(response: Response, connection: Connection, silenceMs: number, signal: AbortSignal): AsyncGenerator<Sent> {
  if (!response.body) throw new ModelError('ANSWER_BROKEN', `${connection.name}: the answer is empty`, { provider: connection.provider, again: true });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '', whole: boolean | undefined, event: string | undefined, data: string[] = [];
  const take = (line: string): Sent | undefined => {
    if (!line) {
      const sent = data.length ? { event, data: data.join('\n') } : undefined;
      event = undefined; data = [];
      return sent;
    }
    const [, name, value] = /^([a-z]+)(?:: ?|$)(.*)$/s.exec(line) ?? [];
    if (name === 'data') data.push(value); else if (name === 'event') event = value;
    return undefined;
  };
  try {
    for (let ended = false; !ended; ) {
      const { done, value } = await within(reader.read(), silenceMs, signal, () => new ModelError('PROVIDER_DOWN', `${connection.name}: nothing came for ${Math.round(silenceMs / 1000)} seconds`, { provider: connection.provider, again: true }));
      ended = done;
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
      whole ??= text.trimStart() ? /^[\s\uFEFF]*[[{<"]/.test(text) : undefined;
      if (whole) { if (text.length > LONGEST) break; continue; }
      const lines = text.split(/\r\n|\n|\r(?!$)/);
      text = ended ? '' : lines.pop()!;
      for (const line of ended ? [...lines, ''] : lines) { const sent = take(line); if (sent) yield sent; }
    }
    if (whole) yield { data: text.trim() };
  } finally { void reader.cancel().catch(() => undefined); }
}

/** The pieces as JSON. What cannot be read ends the answer: half a call must never be run. */
export async function* piecesOf(sent: AsyncIterable<Sent>, connection: Connection): AsyncGenerator<{ event?: string; piece: Record<string, unknown> }> {
  const read = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };
  for await (const { event, data } of sent) {
    const whole = read(data);
    // Some servers send one object for each line, without the empty line that ends an event.
    for (const line of whole === undefined ? data.split('\n').filter(one => one.trim()) : [data]) {
      if (line.trim() === '[DONE]') { yield { event: 'done', piece: {} }; continue; }
      const piece = whole ?? read(line);
      if (piece === undefined) throw /^\s*</.test(data) ? new ModelError('WRONG_ADDRESS', `${connection.name}: a web page came back instead of an answer`, { provider: connection.provider })
        : new ModelError('ANSWER_BROKEN', `${connection.name}: what came back cannot be read`, { provider: connection.provider, again: true });
      if (typeof piece === 'object' && piece !== null) yield { event, piece: piece as Record<string, unknown> };
    }
  }
}
