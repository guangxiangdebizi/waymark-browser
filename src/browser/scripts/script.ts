import type { BatchStep } from '../Batch.js';
import type { ExpectSpec } from '../Expect.js';

/** What a run of a script has to be given. It holds the name, never a value (#147). A form can be drawn from the list. */
export interface ScriptInput {
  name: string;
  kind: 'text' | 'secret' | 'number' | 'date' | 'choice' | 'boolean';
  required: boolean;
  /** Where it goes, in the words of the page. */
  label?: string;
}

/**
 * draft: no run has shown yet that it reaches its end state. validated: the last run on a fresh page did. suspect: its
 * last run left the way. A script saved before there were states has none and is `unknown`.
 */
export type ScriptState = 'draft' | 'validated' | 'suspect' | 'unknown';

export interface FormFactor { width: number; height: number; pointer: 'fine' | 'coarse' }
export interface ScriptFailure { at: string; /** The step, or `end` when all were carried out and the end state was missing. */ step: number | 'end'; reason: string }

export interface ScriptRecordOfRuns {
  /** The rules that made it, or `hand`. */
  by: 'hand' | `induction/${number}`;
  /** The runs it was made from, by session. */
  sources?: string[];
  profile?: string;
  /** The last few runs that decided whether it is trusted. */
  validations?: Array<{ at: string; ok: boolean; step?: number | 'end' }>;
  lastSuccess?: string;
  lastFailure?: ScriptFailure;
}

export interface DeclarativeScript {
  name: string;
  description?: string;
  steps: BatchStep[];
  createdAt: string;
  updatedAt: string;
  synthesizedFrom?: string;
  /** With inputs, `{{name}}` in a step stands for one of them. */
  inputs?: ScriptInput[];
  /** What has to be true at the end. Without it nothing says that a run did its work. */
  end?: ExpectSpec;
  state?: Exclude<ScriptState, 'unknown'>;
  history?: ScriptRecordOfRuns;
  /** The screen it was last seen working on. */
  formFactor?: FormFactor;
}

export const stateOf = (script: DeclarativeScript): ScriptState => script.state ?? 'unknown';

const target = (step: BatchStep): string => {
  const query = step.find ?? step.target ?? step, name = query.name ?? query.text;
  return [query.role, name && `"${name}"`, query.selector].filter(Boolean).join(' ');
};
/** A step in a few words, with the names of its inputs in place of their values. */
export function stepWords(step: BatchStep): string {
  return [step.kind, step.kind === 'navigate' ? step.url : step.key ?? target(step)].filter(Boolean).join(' ');
}
