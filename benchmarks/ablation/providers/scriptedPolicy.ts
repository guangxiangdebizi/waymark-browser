import type { ArmSpec } from '../arms.js';
import type { ChatMessage, ScriptedCall, ScriptedDecision, ScriptedPolicy } from './scripted.js';

/**
 * Scripted "model" for the fixture tasks: a fixed plan of abstract operations per task, rendered into whatever tools
 * the arm has (refs from snapshots, direct targets, batches, inline expects, replay). It reads targets and answers
 * from tool results in the conversation; it never sees the verifier's expected state. Scenarios produce the negative
 * cases the verifier must fail. The WebArena pilot tasks (webarenaOps) are planned from their public task text; the
 * pages they expect are Postmill's own (labels and links of its templates at 8cc13eb9).
 */

/** near-miss: the pilot tasks' plausible wrong ending (wrong number, extra text in the biography, subscribed without opening a thread). */
export const SCENARIOS = ['correct', 'approved-unchecked', 'double-submit', 'wrong-record', 'duplicate-final', 'stream-cut', 'near-miss'] as const;
export type Scenario = typeof SCENARIOS[number];

interface Target { role: string; name: string }
/** Found on the page: the first link whose name and position a task text describes, by its address. */
type Place = Target | { selector: string };
type Op =
  | { op: 'fill'; target: Target; value: string }
  | { op: 'check'; target: Target }
  /** observeFirst: look at the page again before this click (ref arms take a fresh snapshot). */
  | { op: 'click'; target: Place | 'found'; expect?: Record<string, unknown>; navigates?: boolean; repeat?: number; observeFirst?: boolean }
  | { op: 'go'; url: string | ((memory: Memory) => string) }
  | { op: 'read'; purpose: 'find' | 'answer' | 'verify'; parse?: (text: string, memory: Memory) => void }
  | { op: 'done' };

interface Memory { refs: Map<string, string>; refsFresh: boolean; snapshotted: boolean; found?: Target; author?: string; answer?: string; lastText: string }

const ROLE_ALIASES: Record<string, string[]> = {
  textbox: ['textbox', 'text', 'email', 'search', 'tel', 'url', 'number', 'textarea', 'password'],
  link: ['link', 'a'], button: ['button', 'submit'], checkbox: ['checkbox'], radio: ['radio']
};

const isAction = (op: Op) => op.op === 'fill' || op.op === 'check' || op.op === 'click' || op.op === 'go';

const ADA = { full_name: 'Ada Quist', email: 'ada.quist@example.test', department: 'Finance', start_date: '2027-01-11' };

function formOps(scenario: Scenario, v = ADA): Op[] {
  const submit: Op = { op: 'click', target: { role: 'button', name: 'Submit for approval' }, expect: { text: 'Submitted as request' } };
  const ops: Op[] = [
    { op: 'fill', target: { role: 'textbox', name: 'Full name' }, value: v.full_name },
    { op: 'fill', target: { role: 'textbox', name: 'Work email' }, value: v.email },
    { op: 'click', target: { role: 'radio', name: v.department } },
    { op: 'fill', target: { role: 'textbox', name: 'Start date' }, value: v.start_date },
    ...(scenario === 'approved-unchecked' ? [] : [{ op: 'check', target: { role: 'checkbox', name: 'I confirm these details are correct' } } as Op]),
    submit,
    { op: 'read', purpose: 'verify' }
  ];
  // The second submission clicks the same button under the name it now shows ("Approved").
  if (scenario === 'double-submit') ops.push({ op: 'click', target: { role: 'button', name: 'Approved' }, observeFirst: true }, { op: 'read', purpose: 'verify' });
  return [...ops, { op: 'done' }];
}

function contactOps(scenario: Scenario, v = { name: 'Lena Ortiz', city: scenario === 'wrong-record' ? 'Berlin' : 'Porto', phone: '+351 912 000 431' }): Op[] {
  return [
    { op: 'click', target: { role: 'link', name: `Edit ${v.name}, ${v.city}` }, navigates: true, expect: { url: '/edit' } },
    { op: 'fill', target: { role: 'textbox', name: 'Phone' }, value: v.phone },
    { op: 'click', target: { role: 'button', name: 'Save changes' }, expect: { text: 'Saved' }, repeat: scenario === 'duplicate-final' ? 2 : 1 },
    { op: 'read', purpose: 'verify' },
    { op: 'done' }
  ];
}

function orderOps(_scenario: Scenario, v = { customer: 'Mika Tanaka', placed: '2026-11-03' }): Op[] {
  return [
    {
      op: 'read', purpose: 'find', parse: (text, memory) => {
        const line = text.split('\n').find(row => row.includes(v.customer) && row.includes(v.placed));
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

/** An instance of a base task's family (adapters/fixtureInstances.ts), from its text. */
function instanceOps(intent: string, scenario: Scenario): Op[] | null {
  const form = /^Submit the new starter onboarding form for (.+): work email (\S+), department (.+), start date (\S+)\. Confirm /.exec(intent);
  if (form) return formOps(scenario, { full_name: form[1], email: form[2], department: form[3], start_date: form[4] });
  const contact = /change the phone number of (.+) who is based in (.+) to (.+)\. Leave /.exec(intent);
  if (contact) return contactOps(scenario, { name: contact[1], city: contact[2], phone: contact[3] });
  const order = /^Find the order that (.+) placed on (\S+) and report /.exec(intent);
  return order ? orderOps(scenario, { customer: order[1], placed: order[2] }) : null;
}

/** The three Postmill pilot templates (#27, #399, #595), from the task text and the start page's origin only. */
function webarenaOps(intent: string, scenario: Scenario): Op[] | null {
  const me = 'MarvelsGrantMan136', near = scenario === 'near-miss';
  const bio = /^Change my reddit bio to "(.*)"$/.exec(intent)?.[1], forum = /^Open the thread of a trending post on the forum "(.*)" and subscribe\.$/.exec(intent)?.[1];
  const latest = /for the user who made the latest post on the (.*) forum\.$/.exec(intent)?.[1];
  if (bio) {
    const save: Op = { op: 'click', target: { role: 'button', name: 'Save' }, navigates: true, observeFirst: true };
    return [
      { op: 'go', url: `/user/${me}/edit_biography` },
      { op: 'fill', target: { role: 'textbox', name: 'Biography' }, value: near ? `${bio}!` : bio }, { ...save },
      ...(scenario === 'double-submit' ? [{ op: 'fill', target: { role: 'textbox', name: 'Biography' }, value: bio } as Op, { ...save }] : []),
      { op: 'read', purpose: 'verify' }, { op: 'done' }
    ];
  }
  if (forum) return [
    { op: 'go', url: `/f/${forum}` },
    ...(near ? [] : [{ op: 'read', purpose: 'find' } as Op, { op: 'click', target: { selector: '.submission__title a' }, navigates: true } as Op]),
    { op: 'click', target: { selector: '.subscribe-form button' } },
    { op: 'read', purpose: 'verify' }, { op: 'done' }
  ];
  if (latest) return [
    { op: 'go', url: `/f/${latest}/new` },
    { op: 'read', purpose: 'find', parse: (text, memory) => { memory.author = /Submitted by (\S+)/.exec(text)?.[1]; } },
    { op: 'go', url: memory => `/user/${memory.author ?? me}/comments` },
    { op: 'read', purpose: 'answer', parse: (text, memory) => { memory.answer = near ? '10' : String([...text.matchAll(/([-\u2212]?\d+)\s+points/g)].filter(m => /^[-\u2212]/.test(m[1])).length); } },
    { op: 'done' }
  ];
  return null;
}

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
 * description is the task text, with the words that stand in its places as the inputs, and continue with the ordinary
 * plan if there is none or it stopped.
 */
type ReplayState = 'untried' | 'listing' | 'running' | 'finished';
interface Listed { name: string; description: string; inputs?: string[] }

export function scriptFor(scripts: readonly Listed[], task: string): { name: string; params?: Record<string, string> } | undefined {
  for (const s of scripts) {
    const parts = s.description.split(/\{\{(\w+)\}\}/), names = parts.filter((_, i) => i % 2 === 1);
    const found = new RegExp(`^${parts.map((p, i) => (i % 2 ? '(.+?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`).exec(task);
    if (found) return { name: s.name, ...(names.length ? { params: Object.fromEntries(names.map((name, i) => [name, found[i + 1]])) } : {}) };
  }
  return undefined;
}

export class FixturePolicy implements ScriptedPolicy {
  private ops: Op[];
  private cursor = 0;
  private pending?: Op | 'replay';
  private replay: ReplayState = 'untried';
  private intent = '';
  private chosenScript?: ReturnType<typeof scriptFor>;
  private repeatsLeft = 0;
  private readonly reobserved = new Set<Op>();
  private readonly memory: Memory = { refs: new Map(), refsFresh: false, snapshotted: false, lastText: '' };

  constructor(private readonly arm: ArmSpec, taskId: string, private readonly scenario: Scenario) {
    // A pilot task is planned from its text, which arrives with the first request.
    this.ops = TASK_OPS[taskId]?.(scenario) ?? [];
  }

  private plan(): void {
    if (this.ops.length) return;
    const ops = instanceOps(this.intent, this.scenario) ?? webarenaOps(this.intent, this.scenario);
    if (!ops) throw new Error(`No scripted plan for the task ${JSON.stringify(this.intent.slice(0, 80))}`);
    this.ops = ops;
  }

  decide(messages: ChatMessage[]): ScriptedDecision {
    if (!this.intent) this.intent = /^Task: (.*)$/m.exec(messages.find(m => m.role === 'user')?.content ?? '')?.[1] ?? '';
    this.plan();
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
      this.chosenScript = scriptFor((value.scripts ?? []) as Listed[], this.intent);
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

  private target(op: Op & { target: Place | 'found' }): Place {
    const target = op.target === 'found' ? this.memory.found : op.target;
    if (!target) throw new Error('scripted plan: target not found in the page');
    return target;
  }

  /** The compact snapshot names roles by tag or input type (a, text, email); the AX tree by ARIA role. */
  private refOf(target: Place): string {
    if ('selector' in target) return this.refBySelector(target.selector);
    const roles = ROLE_ALIASES[target.role] ?? [target.role];
    for (const role of roles) { const ref = this.memory.refs.get(`${role}|${target.name}`); if (ref) return ref; }
    return 'e0';
  }

  /** What a model sees in the snapshot for these two places: the first post title in the list, the subscribe button. */
  private refBySelector(selector: string): string {
    const wanted = selector.startsWith('.subscribe') ? /^(button|submit)\|(un)?subscribe/i : /^(a|link)\|/;
    const skip = /\|(Postmill|My profile.*|My account|Hot|New|\/f\/.*|Comments)$/;
    for (const [key, ref] of this.memory.refs) if (wanted.test(key) && !skip.test(key)) return ref;
    return 'e0';
  }

  private actArgs(op: Op, byRef: boolean): Record<string, unknown> {
    if (op.op === 'go') return { kind: 'navigate', url: typeof op.url === 'string' ? op.url : op.url(this.memory) };
    const target = this.target(op as Op & { target: Place | 'found' });
    const where = byRef ? { ref: this.refOf(target) } : 'selector' in target ? { selector: target.selector, nth: 0 } : { role: target.role, name: target.name };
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
      return { calls: [{ name: 'replay', args: { action: 'run', ...this.chosenScript } }] };
    }
    if (op.op === 'read') {
      this.cursor++;
      this.pending = op;
      return { calls: [{ name: 'read', args: this.arm.conditionalRead ? { ifNoneMatch: 'last' } : {} }] };
    }
    const byRef = !this.arm.directTarget;
    if (op.op === 'go' && !this.arm.batch) {
      this.cursor++;
      this.memory.refsFresh = false;
      return { calls: [{ name: 'navigate', args: { url: this.actArgs(op, byRef).url } }] };
    }
    if (byRef && op.op === 'click' && op.observeFirst && !this.reobserved.has(op)) { this.reobserved.add(op); this.memory.refsFresh = false; }
    if (byRef && !this.memory.refsFresh) return { calls: [{ name: 'snapshot', args: this.arm.delta && this.memory.snapshotted ? { since: 'last' } : {} }] };
    if (this.arm.batch) {
      const group: Op[] = [];
      while (this.ops[this.cursor] && isAction(this.ops[this.cursor])) group.push(this.ops[this.cursor++]);
      const steps = group.flatMap(item => Array.from({ length: (item as { repeat?: number }).repeat ?? 1 }, () => this.actArgs(item, byRef)));
      if (group.some(item => item.op === 'go' || (item as { navigates?: boolean }).navigates)) this.memory.refsFresh = false;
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
