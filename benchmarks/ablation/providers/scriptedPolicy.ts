import type { ArmSpec } from '../arms.js';
import type { ChatMessage, ScriptedCall, ScriptedDecision, ScriptedPolicy } from './scripted.js';

/**
 * Scripted "model" for the fixture tasks: a fixed plan of abstract operations per task, rendered into whatever tools
 * the arm has (refs from snapshots, direct targets, batches, inline expects, replay). It reads targets and answers
 * from tool results in the conversation; it never sees the verifier's expected state. Scenarios produce the negative
 * cases the verifier must fail.
 */

export const SCENARIOS = ['correct', 'approved-unchecked', 'double-submit', 'wrong-record', 'duplicate-final', 'stream-cut'] as const;
export type Scenario = typeof SCENARIOS[number];

interface Target { role: string; name: string }
type Op =
  | { op: 'fill'; target: Target; value: string }
  | { op: 'check'; target: Target }
  /** observeFirst: look at the page again before this click (ref arms take a fresh snapshot). */
  | { op: 'click'; target: Target | 'found'; expect?: Record<string, unknown>; navigates?: boolean; repeat?: number; observeFirst?: boolean }
  | { op: 'read'; purpose: 'find' | 'answer' | 'verify'; parse?: (text: string, memory: Memory) => void }
  | { op: 'done' };

interface Memory { refs: Map<string, string>; refsFresh: boolean; snapshotted: boolean; found?: Target; answer?: string; lastText: string }

const ROLE_ALIASES: Record<string, string[]> = {
  textbox: ['textbox', 'text', 'email', 'search', 'tel', 'url', 'number', 'textarea', 'password'],
  link: ['link', 'a'], button: ['button', 'submit'], checkbox: ['checkbox'], radio: ['radio']
};

const isAction = (op: Op) => op.op === 'fill' || op.op === 'check' || op.op === 'click';

function formOps(scenario: Scenario): Op[] {
  const submit: Op = { op: 'click', target: { role: 'button', name: 'Submit for approval' }, expect: { text: 'Submitted as request' } };
  const ops: Op[] = [
    { op: 'fill', target: { role: 'textbox', name: 'Full name' }, value: 'Ada Quist' },
    { op: 'fill', target: { role: 'textbox', name: 'Work email' }, value: 'ada.quist@example.test' },
    { op: 'click', target: { role: 'radio', name: 'Finance' } },
    { op: 'fill', target: { role: 'textbox', name: 'Start date' }, value: '2027-01-11' },
    ...(scenario === 'approved-unchecked' ? [] : [{ op: 'check', target: { role: 'checkbox', name: 'I confirm these details are correct' } } as Op]),
    submit,
    { op: 'read', purpose: 'verify' }
  ];
  // The second submission clicks the same button under the name it now shows ("Approved").
  if (scenario === 'double-submit') ops.push({ op: 'click', target: { role: 'button', name: 'Approved' }, observeFirst: true }, { op: 'read', purpose: 'verify' });
  return [...ops, { op: 'done' }];
}

function contactOps(scenario: Scenario): Op[] {
  const city = scenario === 'wrong-record' ? 'Berlin' : 'Porto';
  return [
    { op: 'click', target: { role: 'link', name: `Edit Lena Ortiz, ${city}` }, navigates: true, expect: { url: '/edit' } },
    { op: 'fill', target: { role: 'textbox', name: 'Phone' }, value: '+351 912 000 431' },
    { op: 'click', target: { role: 'button', name: 'Save changes' }, expect: { text: 'Saved' }, repeat: scenario === 'duplicate-final' ? 2 : 1 },
    { op: 'read', purpose: 'verify' },
    { op: 'done' }
  ];
}

function orderOps(): Op[] {
  return [
    {
      op: 'read', purpose: 'find', parse: (text, memory) => {
        const line = text.split('\n').find(row => row.includes('Mika Tanaka') && row.includes('2026-11-03'));
        const id = line && /SO-\d+/.exec(line)?.[0];
        if (id) memory.found = { role: 'link', name: `Details for order ${id}` };
      }
    },
    { op: 'click', target: 'found', navigates: true, expect: { text: 'Tracking code' } },
    { op: 'read', purpose: 'answer', parse: (text, memory) => { memory.answer = /TRK-[A-Z0-9]{4}-\d{4}/.exec(text)?.[0]; } },
    { op: 'done' }
  ];
}

const TASK_OPS: Record<string, (scenario: Scenario) => Op[]> = { 'form-onboarding': formOps, 'contact-edit': contactOps, 'order-lookup': orderOps };

function payloadOf(content: string | null | undefined): Record<string, unknown> {
  const text = content ?? '';
  const start = text.indexOf('\n'), end = text.lastIndexOf('\n[END_UNTRUSTED_PAGE_CONTENT');
  try { return JSON.parse(text.slice(start + 1, end > start ? end : undefined)) as Record<string, unknown>; } catch { return {}; }
}

/** Refs from a compact snapshot (refs map, with delta removals) or from the full AX tree. */
function absorbSnapshot(value: Record<string, unknown>, memory: Memory): void {
  if (typeof value.tree === 'string') {
    memory.refs.clear();
    for (const m of value.tree.matchAll(/- (\S+) ("(?:[^"\\]|\\.)*") \[ref=(e\d+)\]/g)) memory.refs.set(`${m[1]}|${JSON.parse(m[2])}`, m[3]);
  } else if (!value.unchanged) {
    if (!Array.isArray(value.added)) memory.refs.clear();
    for (const ref of (value.removed ?? []) as string[]) for (const [key, id] of memory.refs) if (id === ref) memory.refs.delete(key);
    for (const info of Object.values((value.refs ?? {}) as Record<string, { ref: string; role: string; name: string }>)) memory.refs.set(`${info.role}|${info.name}`, info.ref);
  }
  memory.refsFresh = true;
  memory.snapshotted = true;
}

/**
 * Replay, like a model would use it (no script name derived from the task id): list the library, run the script whose
 * description is the task text, and continue with the ordinary plan if there is none or it stopped.
 */
type ReplayState = 'untried' | 'listing' | 'running' | 'finished';

export class FixturePolicy implements ScriptedPolicy {
  private ops: Op[];
  private cursor = 0;
  private pending?: Op | 'replay';
  private replay: ReplayState = 'untried';
  private intent = '';
  private chosenScript?: string;
  private repeatsLeft = 0;
  private readonly reobserved = new Set<Op>();
  private readonly memory: Memory = { refs: new Map(), refsFresh: false, snapshotted: false, lastText: '' };

  constructor(private readonly arm: ArmSpec, taskId: string, scenario: Scenario) {
    const ops = TASK_OPS[taskId];
    if (!ops) throw new Error(`No scripted plan for task ${taskId}`);
    this.ops = ops(scenario);
  }

  decide(messages: ChatMessage[]): ScriptedDecision {
    if (!this.intent) this.intent = /^Task: (.*)$/m.exec(messages.find(m => m.role === 'user')?.content ?? '')?.[1] ?? '';
    const lastAssistant = messages.map(m => m.role).lastIndexOf('assistant');
    const calls = new Map((messages[lastAssistant]?.tool_calls ?? []).map(call => [call.id, call.function.name]));
    for (const message of messages.slice(lastAssistant + 1)) if (message.role === 'tool') this.absorb(calls.get(message.tool_call_id ?? '') ?? '', payloadOf(message.content));
    return this.next();
  }

  private absorb(tool: string, value: Record<string, unknown>): void {
    if (tool === 'snapshot') absorbSnapshot(value, this.memory);
    if (tool === 'read' && this.pending && this.pending !== 'replay' && this.pending.op === 'read') {
      const text = value.unchanged ? this.memory.lastText : String(value.text ?? '');
      this.memory.lastText = text;
      this.pending.parse?.(text, this.memory);
    }
    if (tool === 'replay' && this.replay === 'listing') {
      this.chosenScript = ((value.scripts ?? []) as Array<{ name: string; description: string }>).find(s => s.description === this.intent)?.name;
      this.replay = this.chosenScript ? 'running' : 'finished';
    } else if (tool === 'replay' && this.replay === 'running') {
      this.replay = 'finished';
      // Replay did the actions; what remains is reading the answer, checking and finishing.
      if (value.ok === true) { this.ops = this.ops.filter(op => op.op === 'done' || (op.op === 'read' && op.purpose !== 'find')); this.cursor = 0; }
      else this.skipCommitted(((value.steps ?? []) as Array<{ dispatched?: boolean }>).filter(step => step.dispatched !== false).length);
    }
    this.pending = undefined;
  }

  /**
   * Review r6 §2.6: a script that stopped leaves its dispatched steps done, the one that failed its check included
   * (its action happened). The plan goes on after them and never through them again; reads stay (they change nothing).
   */
  private skipCommitted(dispatched: number): void {
    let left = dispatched;
    const ops: Op[] = [];
    for (const op of this.ops) {
      if (left > 0 && isAction(op)) {
        const times = (op as { repeat?: number }).repeat ?? 1, done = Math.min(left, times);
        left -= done;
        if (done < times) ops.push({ ...op, repeat: times - done } as Op);
        continue;
      }
      ops.push(op);
    }
    this.ops = ops;
    this.cursor = 0;
  }

  private target(op: Op & { target: Target | 'found' }): Target {
    const target = op.target === 'found' ? this.memory.found : op.target;
    if (!target) throw new Error('scripted plan: target not found in the page');
    return target;
  }

  /** The compact snapshot names roles by tag or input type (a, text, email); the AX tree by ARIA role. */
  private refOf(target: Target): string {
    const roles = ROLE_ALIASES[target.role] ?? [target.role];
    for (const role of roles) { const ref = this.memory.refs.get(`${role}|${target.name}`); if (ref) return ref; }
    return 'e0';
  }

  private actArgs(op: Op, byRef: boolean): Record<string, unknown> {
    const target = this.target(op as Op & { target: Target | 'found' });
    const where = byRef ? { ref: this.refOf(target) } : { role: target.role, name: target.name };
    const what = op.op === 'fill' ? { kind: 'fill', value: op.value } : op.op === 'check' ? { kind: 'fill', value: 'true' } : { kind: 'click' };
    const expect = this.arm.inlineExpect && op.op === 'click' && op.expect ? { expect: op.expect } : {};
    return { ...what, ...where, ...expect };
  }

  private next(): ScriptedDecision {
    const op = this.ops[this.cursor];
    if (!op) return { text: 'Finished.' };
    if (op.op === 'done') return { calls: [{ name: 'done', args: { status: 'completed', ...(this.memory.answer ? { answer: this.memory.answer } : {}) } }] };
    if (this.arm.replay && this.replay === 'untried') {
      this.replay = 'listing';
      this.pending = 'replay';
      return { calls: [{ name: 'replay', args: { action: 'list' } }] };
    }
    if (this.arm.replay && this.replay === 'running') {
      this.pending = 'replay';
      return { calls: [{ name: 'replay', args: { action: 'run', name: this.chosenScript } }] };
    }
    if (op.op === 'read') {
      this.cursor++;
      this.pending = op;
      return { calls: [{ name: 'read', args: this.arm.conditionalRead ? { ifNoneMatch: 'last' } : {} }] };
    }
    const byRef = !this.arm.directTarget;
    if (byRef && op.op === 'click' && op.observeFirst && !this.reobserved.has(op)) { this.reobserved.add(op); this.memory.refsFresh = false; }
    if (byRef && !this.memory.refsFresh) return { calls: [{ name: 'snapshot', args: this.arm.delta && this.memory.snapshotted ? { since: 'last' } : {} }] };
    if (this.arm.batch) {
      const group: Op[] = [];
      while (this.ops[this.cursor] && isAction(this.ops[this.cursor])) group.push(this.ops[this.cursor++]);
      const steps = group.flatMap(item => Array.from({ length: (item as { repeat?: number }).repeat ?? 1 }, () => this.actArgs(item, byRef)));
      if (group.some(item => (item as { navigates?: boolean }).navigates)) this.memory.refsFresh = false;
      return { calls: [{ name: 'batch', args: { steps } }] };
    }
    // One call per reply (protocol turns): a repeated step (the duplicated final Save) is sent again in the next reply.
    const repeat = (op as { repeat?: number }).repeat ?? 1;
    if (this.repeatsLeft === 0) this.repeatsLeft = repeat;
    if (--this.repeatsLeft === 0) this.cursor++;
    if ((op as { navigates?: boolean }).navigates) this.memory.refsFresh = false;
    const call: ScriptedCall = { name: 'act', args: this.actArgs(op, byRef) };
    return { calls: [call] };
  }
}

/** Scenario → provider options: stream-cut keeps cutting from turn 3 on (every retry too). */
export function scenarioCutTurns(scenario: Scenario): number[] | undefined {
  return scenario === 'stream-cut' ? [3] : undefined;
}
