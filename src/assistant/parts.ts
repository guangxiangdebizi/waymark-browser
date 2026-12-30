import type { Help } from './clients/problems.js';
import type { Answer, Reason, Result } from './types.js';

/** What a conversation is on disk and on the page (docs/assistant.md). `parts` are for people, `entries` for the model. */

export type State = 'idle' | 'working' | 'waiting' | 'stopped' | 'trouble';
/** What the person looked at when they said something. */
export interface Place { route: string; kind: string; id?: string; title?: string }

export interface About { site?: string; title?: string; page?: number; task?: string; profile?: string; recipe?: string; run?: string; schedule?: string; name?: string; count?: number; file?: string }
/** Something that came of a call, for the page to show as itself. */
export type Thing =
  | { what: 'table'; columns: string[]; rows: unknown[][]; total: number; href?: string }
  | { what: 'schedule' | 'automation' | 'run' | 'task' | 'page'; id: string }
  | { what: 'picture'; src: string; alt: string }
  | { what: 'file'; name: string; href?: string; bytes?: number }
  | { what: 'script'; name: string; language: string; text: string };

interface Base { id: string; seq: number; turn: number; at: string }
export interface Said extends Base { kind: 'said'; by: 'person' | 'assistant'; text: string; place?: Place; done: boolean }
export interface Thought extends Base { kind: 'thought'; text: string; done: boolean }
export interface Did extends Base {
  kind: 'did'; tool: string; action: string | null; state: 'running' | 'done' | 'failed' | 'refused' | 'stopped'; ms: number | null;
  about: About; input: unknown; output: string; whole: boolean; things: Thing[]; error?: { code?: string; reason?: string; message: string };
}
export type Asked = 'script' | 'package' | 'confirm' | 'grant' | 'help' | 'money';
export interface Asks extends Base {
  kind: 'asks'; what: Asked; state: 'open' | 'allowed' | 'refused' | 'gone'; for: string | null;
  title: string; says: string; request: string | null; until: string | null; always: boolean; risk?: string; page?: number; shows?: Thing;
  /** The call that needs a yes, for the page to say it in its language. `says` has all that goes out with it. */
  call?: { tool: string; action: string | null; about: About };
}
export interface Trouble extends Base { kind: 'trouble'; reason: Reason; message: string; provider: string; helps: Help[]; until?: string }
export interface Note extends Base { kind: 'note'; code: 'stopped' | 'summed-up' | 'model-changed' | 'resumed' | 'allowed-elsewhere'; values: Record<string, unknown> }
export type Part = Said | Thought | Did | Asks | Trouble | Note;
/** A part before it has its number and place. */
export type NewPart = { [K in Part['kind']]: Omit<Extract<Part, { kind: K }>, keyof Base> }[Part['kind']];

/**
 * What the model is told, in order. `aside`: words of Waymark and not of the person, such as what was decided. `part`:
 * the call a result belongs to, whose whole output is in a file of its own.
 */
export type Entry =
  | { kind: 'person'; text: string; aside?: true }
  | { kind: 'answer'; answer: Answer }
  | { kind: 'results'; results: (Result & { part: string })[] };

export interface Conversation {
  id: string;
  title: string;
  /** Named by the person, so nothing else names it. */
  named?: true;
  state: State;
  connection: string | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  seq: number;
  /** The last number a person has seen. */
  seen: number;
  turn: number;
  usage: { input: number; output: number; calls: number; cost: number | null };
  room: number;
  /** The core waits by itself and goes on. */
  pause?: { reason: Reason; until: string };
  deletedAt?: string;
  parts: Part[];
  entries: Entry[];
  /** Before this entry answers go back without what only their provider reads, and before the other one results are left out. */
  plainBefore: number;
  shortBefore: number;
  /** What came before `upTo`, in a few words. The person's own words stay as they were. */
  summary?: { text: string; upTo: number };
  /** How much more or less a text takes than it was thought to, learnt from what the provider counted. */
  weight: number;
  /** Tools of the last request, so that a change of them is noticed. */
  tools?: string;
  loaded?: string[];
}

export interface Row { id: string; title: string; state: State; updatedAt: string; seq: number; unread: boolean }
export const rowOf = ({ id, title, state, updatedAt, seq, seen }: Conversation): Row => ({ id, title, state, updatedAt, seq, unread: seq > seen });
