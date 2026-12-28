import { decodeChatBody, encodeChatMessages, extractChatUsage } from './openaiChat.js';
import type { ModelProvider, ModelRequest, Transport, WireRequest, WireResponse } from './types.js';

/**
 * Deterministic stand-in for a model, for harness tests only. It speaks the Chat Completions wire format so the same
 * decode and usage whitelist run as for DeepSeek. Its usage numbers are SYNTHETIC: prompt "tokens" are UTF-8 bytes of
 * the request body (cache hits = bytes shared with the previous request body's prefix), completion "tokens" are bytes
 * of the reply message. They are not token counts or estimates of any real model; every run says synthetic.
 */

export interface ScriptedCall { name: string; args: Record<string, unknown> }
export type ScriptedDecision = { calls: ScriptedCall[] } | { text: string };

/** Decides the next reply from the decoded chat messages; called once per delivered reply. */
export interface ScriptedPolicy { decide(messages: ChatMessage[]): ScriptedDecision }

export interface ChatMessage { role: string; content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string }

export interface ScriptedOptions {
  /** Turn numbers (1-based) whose response body is cut in half, on every retry: a provider stream that keeps dropping. */
  cutTurns?: number[];
  idPrefix?: string;
}

function sharedPrefix(a: string, b: string): number {
  const x = Buffer.from(a), y = Buffer.from(b), n = Math.min(x.length, y.length);
  let i = 0;
  while (i < n && x[i] === y[i]) i++;
  return i;
}

export class ScriptedProvider implements ModelProvider {
  readonly kind = 'scripted' as const;
  readonly model = 'scripted';
  readonly synthetic = true;
  readonly send: Transport;
  private previousBody = '';
  private delivered = 0;
  private responses = 0;

  constructor(private readonly policy: ScriptedPolicy, private readonly options: ScriptedOptions = {}) {
    this.send = async wire => this.reply(wire);
  }

  encode(request: ModelRequest): WireRequest {
    return { url: 'scripted://chat/completions', body: JSON.stringify({ model: this.model, messages: encodeChatMessages(request), tools: request.tools.map(tool => ({ type: 'function', function: tool })) }) };
  }

  private reply(wire: WireRequest): WireResponse {
    const turn = this.delivered + 1;
    const messages = (JSON.parse(wire.body) as { messages: ChatMessage[] }).messages;
    const cut = this.options.cutTurns?.includes(turn);
    // A cut reply is never delivered, so the policy is not consulted (its state must not advance).
    const decision: ScriptedDecision = cut ? { text: '' } : this.policy.decide(messages);
    const message = 'calls' in decision
      ? { role: 'assistant', content: null, tool_calls: decision.calls.map((call, i) => ({ id: `call_${turn}_${i}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
      : { role: 'assistant', content: decision.text };
    const hit = sharedPrefix(this.previousBody, wire.body), bytes = Buffer.byteLength(wire.body), out = Buffer.byteLength(JSON.stringify(message));
    this.previousBody = wire.body;
    this.responses++;
    const body = JSON.stringify({
      id: `${this.options.idPrefix ?? 'scripted'}-${this.responses}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: this.model, system_fingerprint: 'scripted-v1',
      choices: [{ index: 0, message, finish_reason: 'calls' in decision ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: bytes, completion_tokens: out, total_tokens: bytes + out, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: bytes - hit, completion_tokens_details: { reasoning_tokens: 0 } }
    });
    if (cut) return { status: 200, bodyText: body.slice(0, Math.floor(body.length / 2)) };
    this.delivered++;
    return { status: 200, bodyText: body };
  }

  decode(response: WireResponse) { return decodeChatBody(response); }
  extractUsage(usageRaw: unknown) { return extractChatUsage(usageRaw); }
}
