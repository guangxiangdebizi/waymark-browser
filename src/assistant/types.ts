/** What a conversation with a model consists of, in a form of its own: every protocol is made from it and read into it. */

export type ModelApi = 'openai-chat' | 'openai-responses' | 'anthropic';

/** Why an answer could not be had. The page says each in its own words and offers a next step. */
export type Reason =
  | 'NO_CONNECTION' | 'CONNECTION_GONE' | 'KEY_REFUSED' | 'NO_CREDIT' | 'TOO_FAST' | 'MODEL_GONE' | 'NO_TOOLS' | 'TOO_LONG' | 'TOO_SMALL' | 'NOT_REACHED' | 'WRONG_ADDRESS' | 'NOT_SERVED_HERE'
  | 'PROVIDER_DOWN' | 'ANSWER_BROKEN' | 'NOT_TAKEN' | 'DECLINED' | 'WENT_ROUND' | 'RESTARTED';

export interface Connection {
  api: ModelApi;
  baseUrl: string;
  key: string | null;
  headers: Record<string, string>;
  provider: string;
  name: string;
}

export interface ToolSpec { name: string; description?: string; inputSchema: Record<string, unknown> }
/** `broken`: arguments nobody can read, as the model wrote them. */
export interface Call { id: string; name: string; input: Record<string, unknown>; broken?: string }

/** `raw`: the answer word for word, because most providers want it back like that, with fields only they know. */
export interface Answer { role: 'assistant'; text: string; calls: Call[]; raw?: { api: ModelApi; model: string; provider: string; body: unknown } }
export interface Result { id: string; name: string; text: string; failed?: boolean }
export type Message = { role: 'person'; text: string } | Answer | { role: 'results'; results: Result[] };

/** Tokens. `input` counts everything that was sent, also what the provider had kept from the time before. */
export interface Usage { input: number; output: number; cached?: number; cost?: number }

/** `full`: the context has no more room. `again`: the provider wants to go on and is asked once more. */
export type Stop = 'done' | 'calls' | 'length' | 'full' | 'declined' | 'again';
export type ModelEvent =
  | { type: 'text'; text: string }
  | { type: 'thought'; text: string }
  | { type: 'end'; answer: Answer; stop: Stop; usage?: Usage }
  /** Nothing goes wrong: the provider asks for a pause, and it is kept. */
  | { type: 'pause'; until: number; reason: Reason }
  /** The line broke in the middle of an answer. It is asked again, and what came so far does not count. */
  | { type: 'restart' };

export interface Ask {
  connection: Connection;
  model: string;
  system: string;
  tools: ToolSpec[];
  messages: Message[];
  signal: AbortSignal;
  /** The longest answer, where a provider wants to be told. */
  longest?: number;
}

export type Fetch = (address: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => Promise<Response>;
