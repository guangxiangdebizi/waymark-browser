import type { Ask, Stop, Usage } from '../types.js';
import { answered, argumentsOf, bearer, callOf, countOf, isNode, parametersOf, rawFor, resultsFor, textOf, type Node, type Protocol } from './protocol.js';

/** Responses, the protocol with which OpenAI's current models call tools. Nothing is kept at OpenAI: what it reasoned comes back sealed and is sent along. */

function inputOf(ask: Ask): Node[] {
  const out: Node[] = [];
  ask.messages.forEach((message, i) => {
    if (message.role === 'person') out.push({ role: 'user', content: [{ type: 'input_text', text: message.text }] });
    else if (message.role === 'assistant') {
      const raw = rawFor(message, ask);
      if (Array.isArray(raw)) { const calls = message.calls.values(); out.push(...(raw as Node[]).map(item => { const call = item.type === 'function_call' ? calls.next().value : undefined; return call?.broken === undefined ? item : { ...item, arguments: argumentsOf(call) }; })); }
      else out.push(...message.text ? [{ role: 'assistant', content: [{ type: 'output_text', text: message.text }] }] : [], ...message.calls.map(call => ({ type: 'function_call', call_id: call.id, name: call.name, arguments: argumentsOf(call) })));
      const next = ask.messages[i + 1];
      for (const result of resultsFor(message, next?.role === 'results' ? next.results : undefined)) out.push({ type: 'function_call_output', call_id: result.id, output: result.text || '(nothing)' });
    }
  });
  return out;
}

function usageOf(value: unknown): Usage | undefined {
  if (!isNode(value)) return undefined;
  const cached = isNode(value.input_tokens_details) ? countOf(value.input_tokens_details.cached_tokens) : 0;
  return { input: countOf(value.input_tokens), output: countOf(value.output_tokens), ...cached && { cached } };
}

export const openaiResponses: Protocol = {
  path: '/responses',
  headers: bearer,
  body: ask => ({
    model: ask.model, instructions: ask.system, input: inputOf(ask), stream: true, store: false, include: ['reasoning.encrypted_content'],
    ...ask.tools.length && { tools: ask.tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description ?? tool.name, parameters: parametersOf(tool), strict: false })) }
  }),
  async *read(pieces, ask, refused) {
    const items: Node[] = [];
    let usage: Usage | undefined, stop: Stop | undefined, text = '';
    for await (const { event, piece } of pieces) {
      const type = textOf(piece.type) || event || (piece.object === 'response' ? 'response.completed' : '');
      if (type === 'error' || type === 'response.failed' || piece.error) throw refused(piece);
      if (type === 'response.output_text.delta' || type === 'response.refusal.delta') { text += textOf(piece.delta); yield { type: 'text', text: textOf(piece.delta) }; }
      else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') yield { type: 'thought', text: textOf(piece.delta) };
      else if (type === 'response.output_item.done' && isNode(piece.item)) items.push(piece.item);
      else if (type === 'response.completed' || type === 'response.incomplete') {
        const whole = isNode(piece.response) ? piece.response : piece;
        usage = usageOf(whole.usage);
        const why = isNode(whole.incomplete_details) ? textOf(whole.incomplete_details.reason) : '';
        stop = type === 'response.completed' && whole.status !== 'incomplete' ? 'done' : why === 'content_filter' ? 'declined' : 'length';
        // Some send the items only here, all at once.
        if (!items.length && Array.isArray(whole.output)) items.push(...whole.output.filter(isNode));
        if (!text) for (const item of items) for (const part of Array.isArray(item.content) ? item.content.filter(isNode) : []) if (part.type === 'output_text' && textOf(part.text)) { text += textOf(part.text); yield { type: 'text', text: textOf(part.text) }; }
      }
    }
    if (!stop) throw refused(undefined);
    const calls = items.filter(({ type }) => type === 'function_call').map(item => callOf(textOf(item.call_id) || textOf(item.id), textOf(item.name), item.arguments));
    yield answered(ask, text, calls, items, stop, usage);
  }
};
