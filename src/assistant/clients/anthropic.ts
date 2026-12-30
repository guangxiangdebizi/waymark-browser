import type { Ask, Call, Stop, Usage } from '../types.js';
import { answered, callOf, countOf, isNode, rawFor, resultsFor, textOf, type Node, type Protocol } from './protocol.js';

/**
 * The Messages protocol of Anthropic, and of the many who offer it beside their own. The conversation only ever grows
 * at its end: blocks of thinking are signed for everything before them, and go back exactly as they came.
 */

/** Where nothing is known about a model. An answer that is longer goes on when it is asked again. */
const LONGEST = 16_384;
const TOOL_NAME = /[^a-zA-Z0-9_-]/g;

function messagesOf(ask: Ask): Node[] {
  const out: Node[] = [];
  const person = (blocks: Node[]) => { const last = out.at(-1); if (last?.role === 'user') (last.content as Node[]).push(...blocks); else out.push({ role: 'user', content: blocks }); };
  ask.messages.forEach((message, i) => {
    if (message.role === 'person') person([{ type: 'text', text: message.text || '…' }]);
    else if (message.role === 'assistant') {
      const raw = rawFor(message, ask);
      // It sends a text without a word in it now and then, and refuses to have it back.
      const own = Array.isArray(raw) ? (raw as Node[]).filter(({ type, text }) => type !== 'text' || textOf(text).trim()) : [];
      const blocks = own.length ? own : [...message.text.trim() ? [{ type: 'text', text: message.text }] : [], ...message.calls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input }))];
      out.push({ role: 'assistant', content: blocks.length ? blocks : [{ type: 'text', text: '…' }] });
      const next = ask.messages[i + 1];
      const results = resultsFor(message, next?.role === 'results' ? next.results : undefined);
      if (results.length) person(results.map(result => ({ type: 'tool_result', tool_use_id: result.id, content: result.text || '(nothing)', ...result.failed && { is_error: true } })));
    }
  });
  return out;
}

const STOPS: Readonly<Record<string, Stop>> = { tool_use: 'calls', max_tokens: 'length', pause_turn: 'again', refusal: 'declined', model_context_window_exceeded: 'full' };

function usageOf(value: unknown, before?: Usage): Usage | undefined {
  if (!isNode(value)) return before;
  const cached = countOf(value.cache_read_input_tokens), written = countOf(value.cache_creation_input_tokens);
  // The first event has what was sent, the last one what was answered; some have both in the last.
  const input = countOf(value.input_tokens) + cached + written || before?.input || 0;
  return { input, output: Math.max(countOf(value.output_tokens), before?.output ?? 0), ...cached || before?.cached ? { cached: cached || before?.cached } : {} };
}

/** What is the same in every request of a conversation is kept by the provider for a while and costs a tenth then. */
const keep = { cache_control: { type: 'ephemeral' } };

export const anthropic: Protocol = {
  path: '/v1/messages',
  headers: ({ key, provider }) => ({
    'anthropic-version': '2023-06-01',
    // Others read one of the two, and nobody says which.
    ...key && (provider === 'anthropic' ? { 'x-api-key': key } : { 'x-api-key': key, authorization: `Bearer ${key}` })
  }),
  body(ask) {
    const messages = messagesOf(ask), kept = /claude/i.test(ask.model);
    const last = messages.at(-1)?.content as Node[] | undefined;
    if (kept && last?.length) last[last.length - 1] = { ...last.at(-1), ...keep };
    return {
      model: ask.model, max_tokens: ask.longest ?? LONGEST, stream: true, system: [{ type: 'text', text: ask.system, ...kept && keep }], messages,
      ...ask.tools.length && { tools: ask.tools.map(tool => ({ name: tool.name.replace(TOOL_NAME, '_'), description: tool.description ?? tool.name, input_schema: { type: 'object', ...tool.inputSchema } })) }
    };
  },
  async *read(pieces, ask, refused) {
    const blocks: Node[] = [], written = new Map<Node, string>();
    let usage: Usage | undefined, said: string | undefined, over = false, now: Node | undefined;
    const at = (index: unknown) => typeof index === 'number' ? blocks[index] : now;
    for await (const { event, piece } of pieces) {
      const type = textOf(piece.type) || event;
      if (type === 'error' || piece.error) throw refused(piece);
      if (type === 'message') { // not streamed
        for (const block of Array.isArray(piece.content) ? piece.content.filter(isNode) : []) { blocks.push(block); if (textOf(block.text)) yield { type: 'text', text: textOf(block.text) }; else if (textOf(block.thinking)) yield { type: 'thought', text: textOf(block.thinking) }; }
        said = textOf(piece.stop_reason); usage = usageOf(piece.usage, usage); over = true;
      } else if (type === 'message_start' && isNode(piece.message)) usage = usageOf(piece.message.usage, usage);
      else if (type === 'content_block_start' && isNode(piece.content_block)) {
        now = { ...piece.content_block };
        blocks[typeof piece.index === 'number' ? piece.index : blocks.length] = now;
        if (now.type === 'text' && textOf(now.text)) yield { type: 'text', text: textOf(now.text) };
      } else if (type === 'content_block_delta' && isNode(piece.delta)) {
        const { delta } = piece, block = at(piece.index);
        if (!block) continue;
        if (delta.type === 'text_delta') { block.text = textOf(block.text) + textOf(delta.text); if (delta.text) yield { type: 'text', text: textOf(delta.text) }; }
        else if (delta.type === 'thinking_delta') { block.thinking = textOf(block.thinking) + textOf(delta.thinking); if (delta.thinking) yield { type: 'thought', text: textOf(delta.thinking) }; }
        else if (delta.type === 'signature_delta') block.signature = textOf(block.signature) + textOf(delta.signature);
        else if (delta.type === 'input_json_delta') written.set(block, (written.get(block) ?? '') + textOf(delta.partial_json));
        else if (delta.type === 'citations_delta') block.citations = [...Array.isArray(block.citations) ? block.citations : [], delta.citation];
      } else if (type === 'message_delta') {
        if (isNode(piece.delta) && piece.delta.stop_reason) said = textOf(piece.delta.stop_reason);
        usage = usageOf(piece.usage, usage);
      } else if (type === 'message_stop') over = true;
    }
    if (!over && !said) throw refused(undefined);
    const calls: Call[] = [], whole = blocks.filter(Boolean);
    for (const block of whole) if (block.type === 'tool_use') {
      const call = callOf(textOf(block.id) || `toolu_${Math.random().toString(36).slice(2, 12)}`, textOf(block.name), written.get(block) || block.input);
      block.id = call.id; block.input = call.input;
      calls.push(call);
    }
    yield answered(ask, whole.filter(({ type }) => type === 'text').map(({ text }) => textOf(text)).join(''), calls, whole, STOPS[said ?? ''] ?? 'done', usage);
  }
};
