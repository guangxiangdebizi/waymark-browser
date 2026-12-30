import type { Patience } from './clients/ask.js';
import type { Asks, Conversation, NewPart, Place } from './parts.js';
import type { Connection, Fetch, ToolSpec } from './types.js';

/** What the assistant needs from around it. It knows no HTTP, no MCP and no browser; src/http/assistantApi.ts joins them. */

export interface ToolOutcome { text: string; failed?: boolean }
/** The tools of Waymark for one conversation, under an identity and a task of its own. */
export interface Toolbox {
  tools(): Promise<ToolSpec[]>;
  call(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolOutcome>;
  close(): Promise<void>;
}

/** A connection with its key, ready to be asked. `context`: how much the model reads at once, where the provider says so. */
export interface Ready { id: string; connection: Connection; model: string; context?: number; most?: number; tools?: boolean }

export interface AssistantSettings {
  /** Identical request/response pairs before the no-progress safety stop. */
  repeats?: number;
  /** So many answers of the model without a word of the person, and it asks whether to go on. */
  steps: number;
  /** Tokens a model reads at once, where its provider does not say. */
  contextTokens: number;
  /** Characters of one result that go to the model. */
  resultChars: number;
}

export type Decision = 'allow' | 'refuse';
export type NewAsk = Omit<Extract<NewPart, { kind: 'asks' }>, 'kind' | 'state' | 'for'>;

export interface Ports {
  fetch: Fetch;
  scrub?(text: string): string;
  patience?: Patience;
  settings(): AssistantSettings;
  /** The connection a conversation uses, or the current one; undefined when there is none. */
  ready(connection: string | null, model: string | null): Ready | undefined;
  /** The provider refused tools for this model. True when the turn goes on without them. */
  refuses?(connection: string, model: string): boolean;
  toolbox(one: Conversation): Promise<Toolbox>;
  /** What stays the same through a conversation, and the line before each of the person's words. */
  system(): string;
  around(place?: Place): string;
  /** What only the person may allow after a call: a script that was handed in, a package. */
  waiting?(output: unknown, one: Conversation): NewAsk[];
  /** Carries out what the person decided. A question that is gone throws. */
  decide?(ask: Asks, decision: Decision, more: { always?: boolean; values?: Record<string, unknown> }): Promise<void>;
}
