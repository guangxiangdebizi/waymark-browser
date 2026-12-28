import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import { throwIfUserAborted } from '../core/abortRegistry.js';
import { atomicWriteFile } from '../core/atomicWrite.js';
import { callSignal } from '../core/callSignal.js';
import { API_KEY_RE, AUTH_RE } from './secretText.js';

export interface TraceExportOptions {
  format?: 'sft' | 'dpo';
  days?: number;
  session?: string;
  onlySuccess?: boolean;
  redact?: boolean;
  outputPath?: string;
  includeObservation?: boolean;
}

export interface SftRecord {
  traceId: string;
  sessionId: string;
  taskId?: string;
  agent: string;
  stepIndex: number;
  timestamp: string;
  url: string;
  goal: string;
  observation: string;
  action: unknown;
  diff: string;
  outcome: string;
  successLabel: boolean;
  tokensSaved: number;
}

export interface DpoPair {
  prompt: string;
  chosen: unknown;
  rejected: unknown;
  metadata: { origin: string; sessionId: string; chosenId: string; rejectedId: string };
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)(?:\+?\d{1,3}[-\s.]?)?(?:\d{3,4}[-\s.]?\d{3,4}[-\s.]?\d{4})(?!\d)/g;
const SNAPSHOT_CACHE_LIMIT = 512;
const YIELD_EVERY = 64;
const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

export function redactTraceText(text: string): string {
  return text
    .replace(AUTH_RE, (_, prefix: string) => `${prefix}[REDACTED]`)
    .replace(API_KEY_RE, '[REDACTED]')
    .replace(EMAIL_RE, '[EMAIL_REDACTED]')
    .replace(PHONE_RE, '[PHONE_REDACTED]');
}

function redactValue(val: unknown, redact: boolean): unknown {
  if (!redact) return val;
  if (typeof val === 'string') return redactTraceText(val);
  if (Array.isArray(val)) return val.map(v => redactValue(v, true));
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = /cookie|token|secret|password|auth|otp|pin/i.test(k) ? '[REDACTED]' : redactValue(v, true);
    }
    return out;
  }
  return val;
}

async function loadObservation(
  auditDir: string,
  snapId: string | undefined,
  redact: boolean,
  cache: Map<string, string>
): Promise<string> {
  if (!snapId) return '';
  const cached = cache.get(snapId);
  if (cached !== undefined) {
    cache.delete(snapId);
    cache.set(snapId, cached);
    return cached;
  }
  let value = '';
  try {
    const raw = await readFile(join(auditDir, 'snapshots', `${snapId}.json`), 'utf8');
    const parsed = JSON.parse(raw) as { text?: string };
    const text = (parsed.text ?? '').slice(0, 2000);
    value = redact ? redactTraceText(text) : text;
  } catch { value = ''; }
  if (cache.size >= SNAPSHOT_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(snapId, value);
  return value;
}

const originOfUrl = (url: string): string => { try { return new URL(url).origin; } catch { return ''; } };

export function buildDpoFromSft(sft: SftRecord[]): DpoPair[] {
  const groups = new Map<string, SftRecord[]>();
  for (const r of sft) {
    const key = `${originOfUrl(r.url) || 'unknown'}::${r.goal}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  const pairs: DpoPair[] = [];
  for (const items of groups.values()) {
    const failed = items.filter(x => !x.successLabel);
    const succeeded = items.filter(x => x.successLabel);
    for (const bad of failed) {
      const good = succeeded.find(ok => ok.timestamp >= bad.timestamp) ?? succeeded[succeeded.length - 1];
      if (!good) continue;
      pairs.push({
        prompt: `URL: ${good.url || bad.url}\nGoal: ${good.goal}\nObservation: ${bad.observation || good.observation}`,
        chosen: good.action, rejected: bad.action,
        metadata: { origin: originOfUrl(good.url || bad.url), sessionId: good.sessionId, chosenId: good.traceId, rejectedId: bad.traceId }
      });
    }
  }
  return pairs;
}

export class TraceExporter {
  constructor(private readonly audit: AuditLog, private readonly sessionGoal?: (sessionKey: string) => string | undefined) {}

  private async filterEvents(opts: TraceExportOptions): Promise<AuditEvent[]> {
    const days = opts.days ?? 30;
    const since = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : '';
    return await this.audit.read(since, ev => {
      if (ev.status !== 'success' && ev.status !== 'failure') return false;
      if (opts.onlySuccess && ev.status !== 'success') return false;
      if (opts.session && ev.session !== opts.session && ev.actor?.session !== opts.session) return false;
      return true;
    });
  }

  async buildSft(opts: TraceExportOptions = {}): Promise<SftRecord[]> {
    throwIfUserAborted(callSignal());
    const redact = opts.redact !== false;
    const includeObservation = opts.includeObservation !== false;
    const events = await this.filterEvents(opts);
    const cache = new Map<string, string>();
    const out: SftRecord[] = [];
    for (let stepIndex = 0; stepIndex < events.length; stepIndex++) {
      if (stepIndex > 0 && stepIndex % YIELD_EVERY === 0) {
        throwIfUserAborted(callSignal());
        await yieldLoop();
      }
      const ev = events[stepIndex];
      const rawUrl = ev.after?.url ?? ev.before?.url ?? '';
      const goal = this.sessionGoal?.(ev.session) || ev.actor?.taskId || ev.session;
      const diff = ev.after?.title && ev.before?.title && ev.after.title !== ev.before.title ? `${ev.before.title} -> ${ev.after.title}` : '';
      const obs = includeObservation ? await loadObservation(this.audit.root, ev.basisSnapshotId, redact, cache) : '';
      const saved = Number((ev.detail as { tokensSaved?: number } | undefined)?.tokensSaved ?? 0);
      out.push({
        traceId: ev.id, sessionId: ev.session, ...(ev.actor?.taskId ? { taskId: ev.actor.taskId } : {}),
        agent: ev.actor?.agent ?? 'unknown', stepIndex, timestamp: ev.timestamp,
        url: redact ? redactTraceText(rawUrl) : rawUrl, goal: redact ? redactTraceText(String(goal)) : String(goal),
        observation: obs, action: redactValue({ action: ev.action, target: ev.target }, redact), diff: redact ? redactTraceText(diff) : diff,
        outcome: redact ? redactTraceText(ev.error ?? ev.status) : (ev.error ?? ev.status),
        successLabel: ev.status === 'success', tokensSaved: Number.isFinite(saved) ? saved : 0
      });
    }
    return out;
  }

  async buildDpo(opts: TraceExportOptions = {}): Promise<DpoPair[]> {
    const sft = await this.buildSft({ ...opts, onlySuccess: false });
    return buildDpoFromSft(sft);
  }

  async export(opts: TraceExportOptions = {}): Promise<{ format: 'sft' | 'dpo'; count: number; redacted: boolean; lines: string[]; outputPath?: string }> {
    const format = opts.format ?? 'sft';
    const records = format === 'dpo' ? await this.buildDpo(opts) : await this.buildSft(opts);
    const lines: string[] = [];
    for (let i = 0; i < records.length; i++) {
      if (i > 0 && i % YIELD_EVERY === 0) {
        throwIfUserAborted(callSignal());
        await yieldLoop();
      }
      lines.push(JSON.stringify(records[i]));
    }
    throwIfUserAborted(callSignal());
    if (opts.outputPath) {
      await atomicWriteFile(opts.outputPath, lines.length ? lines.join('\n') + '\n' : '');
    }
    return { format, count: lines.length, redacted: opts.redact !== false, lines: opts.outputPath ? lines.slice(0, 5) : lines, ...(opts.outputPath ? { outputPath: opts.outputPath } : {}) };
  }

  async summary(days = 30): Promise<{ sftRecords: number; dpoPairs: number; sessions: number }> {
    const sft = await this.buildSft({ days, includeObservation: false });
    const dpo = buildDpoFromSft(sft);
    return { sftRecords: sft.length, dpoPairs: dpo.length, sessions: new Set(sft.map(r => r.sessionId)).size };
  }
}
