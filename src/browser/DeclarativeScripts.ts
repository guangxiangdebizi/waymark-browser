import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { join } from 'node:path';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { usage, WaymarkError } from '../errors.js';
import type { BatchStep } from './Batch.js';
import type { TargetQuery } from './perception/isolatedTarget.js';

export interface DeclarativeScript {
  name: string;
  description?: string;
  steps: BatchStep[];
  createdAt: string;
  updatedAt: string;
  synthesizedFrom?: string;
}

const VALID_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const ALLOWED_KINDS = new Set<BatchStep['kind']>([
  'scroll', 'hover', 'wait', 'wait_jitter', 'click', 'fill', 'type', 'press', 'select', 'drag', 'navigate', 'snapshot', 'read'
]);
const GENERIC_ROLES = new Set(['generic', 'div', 'span', 'text', '']);

function assertScriptName(name: string): string {
  if (!VALID_NAME.test(name)) throw usage('Script name must match ^[a-zA-Z0-9_-]{1,64}$.');
  return name;
}

function assertSafeSteps(steps: BatchStep[]): BatchStep[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > 25) {
    throw usage('Declarative scripts require between 1 and 25 steps.');
  }
  return steps.map((step, i) => {
    if (!step || typeof step !== 'object' || !ALLOWED_KINDS.has(step.kind)) {
      throw usage(`Invalid step ${i}: unsupported kind "${String((step as any)?.kind ?? '')}".`);
    }
    const clean = { ...step } as Record<string, unknown>;
    delete clean.script;
    delete clean.eval;
    return clean as unknown as BatchStep;
  });
}

function queryFromEvent(audit: AuditLog, event: AuditEvent, ref?: string): Partial<BatchStep> | undefined {
  if (!ref || !event.basisSnapshotId) return undefined;
  const snap = audit.get(event.id)?.snapshot;
  const info = snap?.refs?.[ref];
  if (!info?.name) return undefined;
  if (!GENERIC_ROLES.has(info.role.toLowerCase())) {
    const find: TargetQuery = { role: info.role, name: info.name, ...(info.frame ? { frame: info.frame } : {}) };
    return { find };
  }
  return { text: info.name, ...(info.frame ? { frame: info.frame } : {}) };
}

function stepFromEvent(audit: AuditLog, event: AuditEvent): BatchStep[] {
  const t = (event.target ?? {}) as Record<string, unknown>;
  if (event.action === 'navigate') {
    const url = typeof t.url === 'string' ? t.url : event.after?.url;
    return url && !url.startsWith('about:') ? [{ kind: 'navigate', url }] : [];
  }
  if (!ALLOWED_KINDS.has(event.action as BatchStep['kind'])) return [];
  const kind = event.action as BatchStep['kind'];
  const baseQuery: Partial<BatchStep> = {
    ...(typeof t.selector === 'string' ? { selector: t.selector } : {}),
    ...(typeof t.text === 'string' ? { text: t.text } : {}),
    ...(t.find && typeof t.find === 'object' ? { find: t.find as TargetQuery } : {}),
    ...(typeof t.nth === 'number' ? { nth: t.nth } : {}),
    ...(typeof t.frame === 'number' ? { frame: t.frame } : {})
  };
  if (kind === 'fill' && Array.isArray(t.fields)) {
    return (t.fields as Array<{ ref?: string }>).flatMap(field => {
      const q = queryFromEvent(audit, event, field.ref) ?? (field.ref ? { ref: field.ref } : {});
      return Object.keys(q).length ? [{ kind: 'fill', ...q, value: '' } as BatchStep] : [];
    });
  }
  const hasDirect = Boolean(baseQuery.selector || baseQuery.text || baseQuery.find);
  const resolved = !hasDirect && typeof t.ref === 'string' ? (queryFromEvent(audit, event, t.ref) ?? { ref: t.ref }) : baseQuery;
  return [{
    kind, ...resolved,
    ...(typeof t.key === 'string' ? { key: t.key } : {}),
    ...(typeof t.direction === 'string' ? { direction: t.direction as BatchStep['direction'] } : {}),
    ...(typeof t.amount === 'number' ? { amount: t.amount } : {}),
    ...(kind === 'type' || kind === 'select' ? { value: '' } : {})
  }];
}

/**
 * File-backed store of reusable zero-JS declarative step sequences (distilled from
 * `repeated_sequence` sessions or saved manually from `batch` invocations).
 */
export class DeclarativeScriptStore {
  private path: string;

  constructor(auditDir: string) {
    this.path = join(auditDir, 'declarative-scripts.json');
  }

  private readAll(): Record<string, DeclarativeScript> {
    if (!existsSync(this.path)) return {};
    try { return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, DeclarativeScript>; } catch { return {}; }
  }

  private writeAll(map: Record<string, DeclarativeScript>): void {
    atomicWriteFileSync(this.path, JSON.stringify(map, null, 2));
  }

  list(): DeclarativeScript[] {
    return Object.values(this.readAll()).sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): DeclarativeScript | undefined {
    return this.readAll()[assertScriptName(name)];
  }

  require(name: string): DeclarativeScript {
    const found = this.get(name);
    if (!found) throw new WaymarkError('TARGET_NOT_FOUND', `No saved script named "${name}".`);
    return found;
  }

  save(input: { name: string; description?: string; steps: BatchStep[]; synthesizedFrom?: string }): DeclarativeScript {
    const name = assertScriptName(input.name);
    const steps = assertSafeSteps(input.steps);
    const all = this.readAll();
    const now = new Date().toISOString();
    const record: DeclarativeScript = {
      name,
      ...(input.description ? { description: input.description } : {}),
      steps,
      createdAt: all[name]?.createdAt ?? now,
      updatedAt: now,
      ...(input.synthesizedFrom ? { synthesizedFrom: input.synthesizedFrom } : {})
    };
    all[name] = record;
    this.writeAll(all);
    return record;
  }

  remove(name: string): boolean {
    const safe = assertScriptName(name);
    const all = this.readAll();
    if (!all[safe]) return false;
    delete all[safe];
    this.writeAll(all);
    return true;
  }

  synthesizeFromAudit(audit: AuditLog, opts: { session?: string; name?: string; description?: string } = {}) {
    const events = audit.all().filter(e => e.status === 'success' && (opts.session ? e.session === opts.session : true));
    const actionable = events.filter(e => e.action === 'navigate' || ALLOWED_KINDS.has(e.action as BatchStep['kind']));
    const targetSession = opts.session ?? actionable.at(-1)?.session;
    const sessionEvents = (targetSession ? actionable.filter(e => e.session === targetSession) : actionable).slice(-25);
    const steps = sessionEvents.flatMap(e => stepFromEvent(audit, e)).slice(0, 25);
    if (!steps.length) throw usage('No replayable successful steps found in the audit ledger.');
    const signature = steps.map(s => s.kind).join(' > ');
    const saved = opts.name ? this.save({ name: opts.name, description: opts.description ?? `Distilled from ${signature}`, steps, synthesizedFrom: targetSession }) : undefined;
    return { session: targetSession, signature, steps, ...(saved ? { saved } : {}) };
  }
}

export interface ManageScriptsInput {
  action: 'list' | 'get' | 'save' | 'delete' | 'synthesize' | 'run';
  name?: string;
  description?: string;
  steps?: BatchStep[];
  session?: string;
  page?: number | string;
  budgetMs?: number;
}

export async function executeScriptCommand(
  store: DeclarativeScriptStore,
  audit: AuditLog,
  runtime: { batch(input: { page?: any; steps: BatchStep[]; budgetMs?: number }): Promise<any> },
  input: ManageScriptsInput
) {
  const needName = (v?: string) => { if (!v) throw usage('name is required'); return v; };
  if (input.action === 'list') return { scripts: store.list() };
  if (input.action === 'get') return { script: store.require(needName(input.name)) };
  if (input.action === 'save') return { ok: true, script: store.save({ name: needName(input.name), description: input.description, steps: input.steps ?? [] }) };
  if (input.action === 'delete') return { ok: true, removed: store.remove(needName(input.name)) };
  if (input.action === 'synthesize') return store.synthesizeFromAudit(audit, { session: input.session, name: input.name, description: input.description });
  const script = store.require(needName(input.name));
  return { script: script.name, ...(await runtime.batch({ page: input.page, steps: script.steps, budgetMs: input.budgetMs })) };
}
