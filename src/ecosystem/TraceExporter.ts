import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';

export interface TraceExportOptions {
  format?: 'sft' | 'dpo';
  days?: number;
  session?: string;
  onlySuccess?: boolean;
  redact?: boolean;
  outputPath?: string;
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

const AUTH_RE = /(authorization[:=]\s*bearer\s+|bearer\s+|authorization[:=]\s*|cookie[:=]\s*|[?&](?:token|code|secret|sig|auth|password|pass|pwd|apikey|api_key)=)([^\s&"';]+)/gi;
const API_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?<!\d)(?:\+?\d{1,3}[-\s.]?)?(?:\d{3,4}[-\s.]?\d{3,4}[-\s.]?\d{4})(?!\d)/g;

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

function loadObservation(auditDir: string, snapId: string | undefined, redact: boolean): string {
  if (!snapId) return '';
  const path = join(auditDir, 'snapshots', `${snapId}.json`);
  if (!existsSync(path)) return '';
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as { text?: string };
    const text = (parsed.text ?? '').slice(0, 2000);
    return redact ? redactTraceText(text) : text;
  } catch { return ''; }
}

const originOfUrl = (url: string): string => { try { return new URL(url).origin; } catch { return ''; } };

export class TraceExporter {
  constructor(private readonly audit: AuditLog, private readonly sessionGoal?: (sessionKey: string) => string | undefined) {}

  private filterEvents(opts: TraceExportOptions): AuditEvent[] {
    const days = opts.days ?? 30;
    const since = days > 0 ? new Date(Date.now() - days * 86_400_000).toISOString() : '';
    return this.audit.all(since).filter(ev => {
      if (ev.status !== 'success' && ev.status !== 'failure') return false;
      if (opts.onlySuccess && ev.status !== 'success') return false;
      if (opts.session && ev.session !== opts.session && ev.actor?.session !== opts.session) return false;
      return true;
    });
  }

  buildSft(opts: TraceExportOptions = {}): SftRecord[] {
    const redact = opts.redact !== false;
    const events = this.filterEvents(opts);
    return events.map((ev, stepIndex) => {
      const rawUrl = ev.after?.url ?? ev.before?.url ?? '';
      const goal = this.sessionGoal?.(ev.session) || ev.actor?.taskId || ev.session;
      const diff = ev.after?.title && ev.before?.title && ev.after.title !== ev.before.title ? `${ev.before.title} -> ${ev.after.title}` : '';
      const obs = loadObservation(this.audit.root, ev.basisSnapshotId, redact);
      const saved = Number((ev.detail as { tokensSaved?: number } | undefined)?.tokensSaved ?? 0);
      return {
        traceId: ev.id, sessionId: ev.session, ...(ev.actor?.taskId ? { taskId: ev.actor.taskId } : {}),
        agent: ev.actor?.agent ?? 'unknown', stepIndex, timestamp: ev.timestamp,
        url: redact ? redactTraceText(rawUrl) : rawUrl, goal: redact ? redactTraceText(String(goal)) : String(goal),
        observation: obs, action: redactValue({ action: ev.action, target: ev.target }, redact), diff: redact ? redactTraceText(diff) : diff,
        outcome: redact ? redactTraceText(ev.error ?? ev.status) : (ev.error ?? ev.status),
        successLabel: ev.status === 'success', tokensSaved: Number.isFinite(saved) ? saved : 0
      };
    });
  }

  buildDpo(opts: TraceExportOptions = {}): DpoPair[] {
    const sft = this.buildSft({ ...opts, onlySuccess: false });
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

  export(opts: TraceExportOptions = {}): { format: 'sft' | 'dpo'; count: number; redacted: boolean; lines: string[]; outputPath?: string } {
    const format = opts.format ?? 'sft';
    const records = format === 'dpo' ? this.buildDpo(opts) : this.buildSft(opts);
    const lines = records.map(r => JSON.stringify(r));
    if (opts.outputPath) {
      mkdirSync(dirname(opts.outputPath), { recursive: true });
      writeFileSync(opts.outputPath, lines.length ? lines.join('\n') + '\n' : '', 'utf8');
    }
    return { format, count: lines.length, redacted: opts.redact !== false, lines: opts.outputPath ? lines.slice(0, 5) : lines, ...(opts.outputPath ? { outputPath: opts.outputPath } : {}) };
  }

  summary(days = 30): { sftRecords: number; dpoPairs: number; sessions: number } {
    const sft = this.buildSft({ days });
    const dpo = this.buildDpo({ days });
    return { sftRecords: sft.length, dpoPairs: dpo.length, sessions: new Set(sft.map(r => r.sessionId)).size };
  }
}
