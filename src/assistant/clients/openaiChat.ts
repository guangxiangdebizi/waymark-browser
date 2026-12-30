import { provider } from '../providers.js';
import type { Ask, Stop, Usage } from '../types.js';
import { answered, argumentsOf, bearer, callOf, countOf, isNode, parametersOf, rawFor, resultsFor, textOf, type Node, type Protocol } from './protocol.js';

/**
 * Chat Completions, the protocol nearly everybody speaks and everybody speaks a little differently. As few fields as
 * possible are sent, because each one is refused somewhere, and an answer is put together with every field it had:
 * DeepSeek wants its `reasoning_content` back, Gemini a signature inside each call, OpenRouter its `reasoning_details`.
 */

function messagesOf(ask: Ask): Node[] {
  const out: Node[] = [{ role: 'system', content: ask.system }];
  ask.messages.forEach((message, i) => {
    if (message.role === 'person') out.push({ role: 'user', content: message.text });
    else if (message.role === 'assistant') {
      const raw = rawFor(message, ask);
      if (isNode(raw)) out.push(message.calls.some(({ broken }) => broken !== undefined) && Array.isArray(raw.tool_calls) ? { ...raw, tool_calls: raw.tool_calls.map((one: Node, at) => message.calls[at]?.broken === undefined ? one : { ...one, function: { ...one.function as Node, arguments: argumentsOf(message.calls[at]) } }) } : raw);
      else out.push({ role: 'assistant', content: message.text || (message.calls.length ? null : '…'), ...message.calls.length && { tool_calls: message.calls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: argumentsOf(call) } })) } });
      const next = ask.messages[i + 1];
      for (const result of resultsFor(message, next?.role === 'results' ? next.results : undefined)) out.push({ role: 'tool', tool_call_id: result.id, content: result.text || '(nothing)' });
    }
  });
  return out;
}

const STOPS: Readonly<Record<string, Stop>> = {
  tool_calls: 'calls', function_call: 'calls', length: 'length', model_length: 'length', max_tokens: 'length', content_filter: 'declined', sensitive: 'declined', refusal: 'declined', model_context_window_exceeded: 'full'
};
/** An answer that ends like this did not end; the words are what the provider would have said as an error. */
const BROKEN = /^(?:error|network_error|insufficient_system_resource|aborted|abort)$/;

/** One more piece onto what is there: texts grow, lists are matched by their number, the rest is the newest. */
function grow(into: Node, piece: Node): void {
  for (const [name, value] of Object.entries(piece)) {
    if (value === null || value === undefined) { if (!(name in into)) into[name] = value; continue; }
    const old = into[name];
    if (typeof value === 'string' && !['role', 'id', 'type', 'name', 'format', 'signature'].includes(name)) into[name] = textOf(old) + value;
    else if (Array.isArray(value)) {
      const list = Array.isArray(old) ? old : (into[name] = []) as unknown[];
      for (const one of value) {
        const same = isNode(one) && typeof one.index === 'number' ? list.find(other => isNode(other) && other.index === one.index && (other.type ?? one.type) === (one.type ?? other.type)) : undefined;
        if (same) grow(same as Node, one as Node); else list.push(isNode(one) ? { ...one } : one);
      }
    } else if (isNode(value) && isNode(old)) grow(old, value);
    else if (!(typeof value === 'string' && value === '')) into[name] = isNode(value) ? { ...value } : value;
  }
}

/** Calls in pieces: by number, else by id, else the one that is being written. */
class Calls {
  readonly all: Node[] = [];
  add(pieces: unknown[]): void {
    for (const piece of pieces) if (isNode(piece)) {
      const { function: written, index, ...rest } = piece;
      const id = textOf(piece.id), name = isNode(written) ? textOf(written.name) : '';
      let call = typeof index === 'number' ? this.all.find(one => one.index === index && (!id || !one.id || one.id === id)) : id ? this.all.find(one => one.id === id) : name && textOf((this.all.at(-1)?.function as Node | undefined)?.name) ? undefined : this.all.at(-1);
      if (!call) this.all.push(call = { index: typeof index === 'number' ? index : this.all.length, type: 'function', function: { name: '', arguments: '' } });
      grow(call, rest);
      const into = call.function as Node;
      if (isNode(written)) {
        const { name: _name, arguments: args, ...other } = written;
        if (name && !into.name) into.name = name;
        into.arguments = isNode(args) ? JSON.stringify(args) : textOf(into.arguments) + textOf(args);
        grow(into, other);
      }
    }
  }
  /** Without an id a result could not be told from another. */
  done(): Node[] {
    return this.all.filter(call => (call.function as Node).name).map((call, i) => { const { index: _index, ...rest } = call; return { ...rest, id: textOf(call.id) || `call_${i + 1}_${Math.random().toString(36).slice(2, 10)}` }; });
  }
}

/** Models that think in the open write it between two marks at the beginning of their answer. */
class Thinking {
  private held = '';
  private inside?: boolean;
  *read(text: string): Generator<{ type: 'text' | 'thought'; text: string }> {
    if (this.inside === false) { yield { type: 'text', text }; return; }
    this.held += text;
    if (this.inside === undefined) {
      const start = this.held.trimStart();
      if ('<think>'.startsWith(start) && start !== '<think>') return;
      this.inside = start.startsWith('<think>');
      if (this.inside) this.held = start.slice(7);
    }
    if (!this.inside) { yield { type: 'text', text: this.held }; this.held = ''; return; }
    const end = this.held.indexOf('</think>');
    if (end < 0) { const keep = this.held.length - 8; if (keep > 0) { yield { type: 'thought', text: this.held.slice(0, keep) }; this.held = this.held.slice(keep); } return; }
    if (end) yield { type: 'thought', text: this.held.slice(0, end) };
    const rest = this.held.slice(end + 8).trimStart();
    this.inside = false; this.held = '';
    if (rest) yield { type: 'text', text: rest };
  }
  *rest(): Generator<{ type: 'text' | 'thought'; text: string }> { if (this.held) yield { type: this.inside ? 'thought' : 'text', text: this.held }; }
}

function usageOf(value: unknown): Usage | undefined {
  if (!isNode(value) || !(countOf(value.prompt_tokens) || countOf(value.completion_tokens))) return undefined;
  const cached = countOf(value.prompt_cache_hit_tokens) || (isNode(value.prompt_tokens_details) ? countOf(value.prompt_tokens_details.cached_tokens) : 0);
  return { input: countOf(value.prompt_tokens), output: countOf(value.completion_tokens), ...cached && { cached }, ...typeof value.cost === 'number' && { cost: value.cost } };
}

export const openaiChat: Protocol = {
  path: '/chat/completions',
  headers: bearer,
  body(ask) {
    const { sends } = provider(ask.connection.provider) ?? {};
    return {
      model: ask.model, messages: messagesOf(ask), stream: true, stream_options: { include_usage: true }, ...sends?.body,
      ...ask.tools.length && { tools: ask.tools.map(tool => ({ type: 'function', function: { name: tool.name, description: (tool.description ?? tool.name).slice(0, 8000), parameters: parametersOf(tool), ...sends?.tool } })) }
    };
  },
  async *read(pieces, ask, refused) {
    const raw: Node = { role: 'assistant', content: null }, calls = new Calls(), thinking = new Thinking();
    let text = '', usage: Usage | undefined, said: string | undefined, over = false;
    for await (const { event, piece } of pieces) {
      if (event === 'done') { over = true; continue; }
      const code = isNode(piece.base_resp) ? countOf(piece.base_resp.status_code) : 0;
      if (piece.error || event === 'error' || code || piece.object === 'error') throw refused(piece);
      usage = usageOf(piece.usage) ?? usage;
      const choice = Array.isArray(piece.choices) ? piece.choices[0] as unknown : undefined;
      if (!isNode(choice)) continue;
      const delta = isNode(choice.delta) ? choice.delta : isNode(choice.message) ? choice.message : {};
      const { tool_calls: more, function_call: old, ...rest } = delta;
      usage = usageOf(choice.usage) ?? usage;
      grow(raw, rest);
      calls.add(Array.isArray(more) ? more : isNode(old) ? [{ function: old }] : []);
      const thought = textOf(rest.reasoning_content) || textOf(rest.reasoning) || textOf(rest.thinking);
      if (thought) yield { type: 'thought', text: thought };
      for (const part of Array.isArray(rest.content) ? rest.content : [rest.content]) {
        // Mistral sends a list of parts once it thinks.
        const inner = isNode(part) && part.type === 'thinking' ? (Array.isArray(part.thinking) ? part.thinking.map(one => isNode(one) ? textOf(one.text) : '').join('') : textOf(part.thinking)) : '';
        if (inner) yield { type: 'thought', text: inner };
        const words = isNode(part) ? part.type === 'thinking' ? '' : textOf(part.text) : textOf(part);
        if (words) for (const one of thinking.read(words)) { if (one.type === 'text') text += one.text; yield one; }
      }
      const finish = textOf(choice.finish_reason);
      if (BROKEN.test(finish)) throw refused({ error: { message: `the answer ended with "${finish}"`, code: 'server_error' } });
      if (finish) said = finish;
    }
    for (const one of thinking.rest()) { if (one.type === 'text') text += one.text; yield one; }
    if (said === undefined && !over) throw refused(undefined);
    const made = calls.done();
    if (made.length) raw.tool_calls = made;
    if (raw.content === null && !made.length) raw.content = '';
    yield answered(ask, text, made.map(call => callOf(call.id as string, textOf((call.function as Node).name), (call.function as Node).arguments)), raw, STOPS[said ?? ''] ?? 'done', usage);
  }
};
