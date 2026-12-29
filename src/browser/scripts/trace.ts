import type { AuditEvent } from '../../audit/AuditLog.js';
import type { RefInfo, SnapshotResult } from '../../core/options.js';
import type { BatchStep } from '../Batch.js';
import { askedQuery, hasTargetQuery, type TargetQuery } from '../perception/isolatedTarget.js';
import { STATE_FLAGS } from '../perception/captureScript.js';
import { textTemplate, urlTemplate } from './template.js';

/** The part of the ledger that induction reads. */
export interface LedgerPort {
  read(since?: string, filter?: (event: AuditEvent) => boolean): Promise<AuditEvent[]>;
  storedSnapshot(id: string): SnapshotResult | undefined;
}

export type StepTarget = TargetQuery;

/** One action of a past run, named so that it can be found on a fresh page. */
export interface TracedStep {
  kind: BatchStep['kind'];
  /** Where in the run's events it stands. */
  at: number;
  target?: StepTarget;
  /** The kind of control as snapshots call it (`text`, `password`, `select`). */
  control?: string;
  /** A value was given. The ledger has only its length; `constant` is what a later snapshot shows of a choice or a tick. */
  takesValue: boolean;
  constant?: string;
  url?: string;
  /** What else belongs to it: key, button, direction, distances. */
  rest: Partial<BatchStep>;
  before?: string;
  after?: string;
  /** Why it cannot be repeated on a fresh page. */
  unusable?: string;
}

export interface TracedRun { session: string; profile?: string; startUrl?: string; steps: TracedStep[]; events: AuditEvent[] }

const REPLAYABLE = new Set(['click', 'fill', 'type', 'paste', 'press', 'select', 'drag', 'hover', 'scroll']);
/** Steps that work on a page. The others move the view or look. */
const WORKING = new Set(['click', 'fill', 'type', 'press', 'select', 'drag', 'upload']);
const EVIDENCE = new Set(['snapshot', 'wait', 'read']);
/** Steps that mean one element, or a point (`at`). Keys and typing go to whatever has the focus when none is named. */
const AIMED = new Set(['click', 'fill', 'select', 'hover']);
/** Ledgers from before #277 have nothing of an act that named its target by role and name. */
export const UNAIMED = 'the ledger does not say what it was aimed at';
const REST = ['key', 'direction', 'amount', 'dx', 'dy', 'offset', 'at', 'button', 'from', 'to'] as const;

/** Snapshots name a control by its tag or input type; a target query asks for its ARIA role. */
const TEXT_INPUTS = ['text', 'textarea', 'email', 'password', 'search', 'tel', 'url', 'number', 'date', 'time', 'datetime-local', 'month', 'week', 'color', 'range', 'file'];
const ROLE_OF: Record<string, string> = { a: 'link', select: 'combobox', submit: 'button', reset: 'button', image: 'textbox', ...Object.fromEntries(TEXT_INPUTS.map(type => [type, 'textbox'])) };
/** Elements without a role of their own are found by their text. */
const ROLELESS = new Set(['', 'generic', 'clickable', 'div', 'span', 'label', 'li', 'summary']);

export const works = (step: Pick<TracedStep, 'kind'>): boolean => WORKING.has(step.kind);
export const relevant = (event: AuditEvent): boolean => event.status === 'success'
  && (REPLAYABLE.has(event.action) || EVIDENCE.has(event.action) || event.action === 'navigate' || event.action === 'tabs.new' || event.action === 'upload');

const roleOf = (info: RefInfo): string => ROLE_OF[info.role.toLowerCase()] ?? info.role.toLowerCase();
const key = (info: RefInfo): string => `${roleOf(info)}\0${info.name.toLowerCase()}\0${info.frame ?? 0}`;

function targetOf(info: RefInfo | undefined, refs: Record<string, RefInfo>): StepTarget | undefined {
  if (!info?.name || info.nameInferred) return undefined;
  const frame = info.frame ? { frame: info.frame } : {};
  if (ROLELESS.has(info.role.toLowerCase())) return { text: info.name, ...frame };
  const twins = Object.values(refs).filter(other => key(other) === key(info));
  return { role: roleOf(info), name: info.name, ...frame, ...(twins.length > 1 ? { nth: twins.indexOf(info) } : {}) };
}

/**
 * An act that named its target: the query as asked, and the element it meant, called what a snapshot calls it. The element
 * is what a script looks for, as after an act by ref; not where the query says more than a name does, which of several
 * (`nth`) or a selector.
 */
function queried(asked: Record<string, unknown>): { query: StepTarget; info?: RefInfo } | undefined {
  const query = askedQuery(asked as Partial<TargetQuery>), element = asked.element as { role: string; name: string } | undefined;
  if (!hasTargetQuery(query)) return undefined;
  return { query, ...(element && !query.selector && query.nth === undefined ? { info: { ...element, ref: '', snapshotId: '', ...(query.frame ? { frame: query.frame } : {}) } } : {}) };
}

const TICKED = new RegExp(`"? (checked|unchecked)(?: (?:${STATE_FLAGS.join('|')}))*$`);
/** What a control shows in a snapshot, for a choice or a tick. A text field shows only that it is filled. */
export function shownChoice(line: string | undefined): string | undefined {
  if (!line) return undefined;
  const selected = / selected=("(?:[^"\\]|\\.)*")/.exec(line);
  if (selected) { try { return JSON.parse(selected[1]) as string || undefined; } catch { return undefined; } }
  const ticked = TICKED.exec(line);
  return ticked ? String(ticked[1] === 'checked') : undefined;
}

class RunReader {
  constructor(private readonly events: AuditEvent[], private readonly ledger: LedgerPort) {}

  steps(): TracedStep[] {
    return this.events.flatMap((event, at) => this.step(event, at));
  }

  private step(event: AuditEvent, at: number): TracedStep[] {
    const asked = (event.target ?? {}) as Record<string, unknown>;
    const base = { at, takesValue: false, rest: {}, before: event.before?.url, after: event.after?.url };
    if (event.action === 'navigate' || event.action === 'tabs.new') {
      const url = typeof asked.url === 'string' ? asked.url : undefined;
      if (event.action === 'navigate' && asked.action !== undefined && asked.action !== 'url') return [{ ...base, kind: 'navigate', unusable: `going ${String(asked.action)} depends on the tab's history` }];
      return url && /^https?:/.test(url) ? [{ ...base, kind: 'navigate', url }] : [];
    }
    if (event.action === 'upload') return [{ ...base, kind: 'upload', unusable: 'a script does not upload files' }];
    if (!REPLAYABLE.has(event.action)) return [];
    const refs = event.basisSnapshotId ? this.ledger.storedSnapshot(event.basisSnapshotId)?.refs ?? {} : {};
    if (event.action === 'fill' && Array.isArray(asked.fields)) {
      return (asked.fields as Array<{ ref?: string }>).map(field => this.named({ ...base, kind: 'fill', takesValue: true }, field.ref, refs, undefined));
    }
    const kind = event.action === 'paste' ? 'fill' : event.action as BatchStep['kind'];
    const rest = Object.fromEntries(REST.filter(name => asked[name] !== undefined).map(name => [name, asked[name]]));
    const step: TracedStep = { ...base, kind, rest, takesValue: ['fill', 'type', 'select'].includes(kind) };
    const ref = typeof asked.ref === 'string' ? asked.ref : undefined;
    if (kind === 'drag' && (ref || typeof asked.to === 'string')) return [{ ...step, unusable: 'a drag between elements is not repeated by name' }];
    const named = this.named(step, ref, refs, queried(asked));
    // On a fresh page there is nothing to add to: typing into a named field and filling it are the same.
    return [named.kind === 'type' && named.target ? { ...named, kind: 'fill' } : named];
  }

  private named(step: TracedStep, ref: string | undefined, refs: Record<string, RefInfo>, asked: ReturnType<typeof queried>): TracedStep {
    if (!ref && !asked) return AIMED.has(step.kind) && !step.rest.at ? { ...step, unusable: UNAIMED } : step;
    const info = ref ? refs[ref] : asked!.info, target = targetOf(info, refs);
    if (!target && asked) return { ...step, target: asked.query };
    if (!target || !info) return { ...step, unusable: info ? 'the element has no name of its own' : 'the ledger has no snapshot that names the element' };
    const constant = step.takesValue ? this.choiceAfter(step.at, key(info)) : undefined;
    return { ...step, target, control: info.role.toLowerCase(), ...(constant === undefined ? {} : { constant }) };
  }

  /** The state of this control in the last snapshot of the same page before it was left. */
  private choiceAfter(at: number, wanted: string): string | undefined {
    const page = this.events[at].pageId, url = this.events[at].after?.url;
    let found: string | undefined;
    for (const event of this.events.slice(at + 1)) {
      if (event.pageId !== page) continue;
      if (event.action === 'snapshot' && event.basisSnapshotId) {
        const refs = this.ledger.storedSnapshot(event.basisSnapshotId)?.refs ?? {};
        found = shownChoice(Object.values(refs).find(info => key(info) === wanted)?.line) ?? found;
      }
      if (event.after?.url !== url) break;
    }
    return found;
  }
}

const collapse = (steps: TracedStep[]): TracedStep[] => steps.filter((step, i) => {
  const next = steps[i + 1];
  // A field filled again and an address opened again: the last one counts.
  return !(next && (step.kind === 'fill' || step.kind === 'navigate') && next.kind === step.kind && next.url === step.url && JSON.stringify(next.target) === JSON.stringify(step.target));
});

export function traceRun(session: string, events: AuditEvent[], ledger: LedgerPort): TracedRun {
  const steps = collapse(new RunReader(events, ledger).steps());
  // Where its work was done: a session can look at another account on the way, and entries of the default profile name none.
  const last = steps.findLast(works), profile = last ? events[last.at].profile : events.find(event => event.profile)?.profile;
  return { session, ...(profile ? { profile } : {}), startUrl: steps.find(step => step.before && !step.before.startsWith('about:'))?.before, steps, events };
}

const sameUrlForm = (a?: string, b?: string): boolean => { const form = a && b ? urlTemplate([a, b]) : undefined; return Boolean(form && !form.loose); };
/** The last step that worked on the page says what a run was for. */
export function sameEnding(a: TracedRun, b: TracedRun): boolean {
  const last = (run: TracedRun) => run.steps.findLast(works) ?? run.steps.at(-1);
  const x = last(a), y = last(b);
  if (!x || !y || x.kind !== y.kind || x.rest.key !== y.rest.key || x.unusable || y.unusable) return false;
  if (x.kind === 'navigate') return sameUrlForm(x.url, y.url);
  const name = (step: TracedStep) => step.target?.name ?? step.target?.text ?? step.target?.selector ?? '';
  return sameUrlForm(x.before, y.before) && Boolean(textTemplate([name(x), name(y)]));
}

/** One session often does the task several times in a row. Each time begins at the same kind of address. */
export function splitRepeats(session: string, events: AuditEvent[], ledger: LedgerPort): TracedRun[] {
  const whole = traceRun(session, events, ledger);
  const starts = whole.steps.filter(step => step.kind === 'navigate' && step.url);
  let best: TracedRun[] = [whole];
  for (const first of starts) {
    const cuts = starts.filter(step => sameUrlForm(first.url, step.url)).map(step => step.at);
    if (cuts.length < 2 || cuts[0] !== first.at) continue;
    const parts = cuts.map((from, i) => traceRun(session, events.slice(from, cuts[i + 1]), ledger)).filter(part => part.steps.some(works));
    const repeats = parts.length ? parts.filter(part => sameEnding(part, parts.at(-1)!)) : [];
    if (repeats.length > best.length) best = repeats;
  }
  return best;
}
