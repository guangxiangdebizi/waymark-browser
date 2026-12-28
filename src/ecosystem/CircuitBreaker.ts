import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AuditLog } from '../audit/AuditLog.js';
import { atomicWriteFileSync } from '../core/atomicWrite.js';

export interface BreakerSnapshot {
  profile: string;
  state: 'closed' | 'open';
  reason?: string;
  signals?: string[];
  trippedAt?: string;
  writesLastHour: number;
}

/**
 * Per-profile circuit breaker and sliding-window write rate limiter for autonomous workflows (#7).
 * Immediately halts mutating actions once a challenge, shadowban, soft-block, or logout occurs.
 */
export class CircuitBreaker {
  private readonly openStates = new Map<string, { reason: string; signals: string[]; trippedAt: string }>();
  private readonly writeLog = new Map<string, number[]>();
  private unreadable?: string;

  /** With a file, open breakers and the last hour's writes survive a restart. */
  constructor(private readonly audit: AuditLog, private readonly now: () => number = () => Date.now(), private readonly file?: string) {
    if (file) this.restore(file);
  }

  private restore(file: string): void {
    let text: string;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.unreadable = file;
      return;
    }
    try {
      const saved = JSON.parse(text) as { open: Record<string, { reason: string; signals: string[]; trippedAt: string }>; writes: Record<string, number[]> };
      for (const [profile, state] of Object.entries(saved.open)) this.openStates.set(profile, state);
      for (const [profile, times] of Object.entries(saved.writes)) this.writeLog.set(profile, times.filter(Number.isFinite));
    } catch { this.unreadable = file; }
  }

  /** Saved before the caller acts, so a crash right after a write cannot forget it. */
  private save(): void {
    if (!this.file) return;
    for (const profile of this.writeLog.keys()) if (!this.pruneWrites(profile).length) this.writeLog.delete(profile);
    mkdirSync(dirname(this.file), { recursive: true });
    atomicWriteFileSync(this.file, JSON.stringify({ open: Object.fromEntries(this.openStates), writes: Object.fromEntries(this.writeLog) }, null, 2) + '\n');
  }

  private pruneWrites(profile: string): number[] {
    const cutoff = this.now() - 3_600_000;
    const recent = (this.writeLog.get(profile) ?? []).filter(ts => ts >= cutoff);
    this.writeLog.set(profile, recent);
    return recent;
  }

  isOpen(profile: string): boolean { return this.openStates.has(profile); }

  canWrite(profile: string, maxWritesPerHour?: number): { allowed: boolean; reason?: string; writesLastHour: number } {
    const open = this.openStates.get(profile);
    const writesLastHour = this.pruneWrites(profile).length;
    // Unknown history is not a clean history.
    if (this.unreadable) return { allowed: false, reason: `Circuit breaker state cannot be read: ${this.unreadable}. Repair or delete the file, then restart.`, writesLastHour };
    if (open) return { allowed: false, reason: `Circuit breaker open: ${open.reason}`, writesLastHour };
    if (maxWritesPerHour !== undefined && writesLastHour >= maxWritesPerHour) {
      return { allowed: false, reason: `Hourly write cap reached (${writesLastHour}/${maxWritesPerHour})`, writesLastHour };
    }
    return { allowed: true, writesLastHour };
  }

  recordWrite(profile: string): number {
    const recent = this.pruneWrites(profile);
    recent.push(this.now());
    this.save();
    return recent.length;
  }

  trip(profile: string, reason: string, signals: string[] = []): BreakerSnapshot {
    const trippedAt = new Date(this.now()).toISOString();
    this.openStates.set(profile, { reason, signals, trippedAt });
    this.save();
    this.audit.record({ profile, action: 'ecosystem.breaker_tripped', status: 'warning', detail: { reason, signals } });
    return this.statusFor(profile);
  }

  reset(profile: string): BreakerSnapshot {
    const had = this.openStates.delete(profile);
    if (had) {
      this.save();
      this.audit.record({ profile, action: 'ecosystem.breaker_reset', status: 'info' });
    }
    return this.statusFor(profile);
  }

  statusFor(profile: string): BreakerSnapshot {
    const open = this.openStates.get(profile);
    return {
      profile,
      state: open ? 'open' : 'closed',
      ...(open ? { reason: open.reason, signals: open.signals, trippedAt: open.trippedAt } : {}),
      writesLastHour: this.pruneWrites(profile).length
    };
  }

  listStatuses(): BreakerSnapshot[] {
    const profiles = new Set<string>([...this.openStates.keys(), ...this.writeLog.keys()]);
    return [...profiles].sort().map(p => this.statusFor(p));
  }
}

const breakers = new WeakMap<AuditLog, CircuitBreaker>();

/** One breaker per instance, shared by the MCP tool that trips it and the settings page where a person clears it. */
export function breakerFor(audit: AuditLog): CircuitBreaker {
  let breaker = breakers.get(audit);
  if (!breaker) breakers.set(audit, breaker = new CircuitBreaker(audit, undefined, resolve(dirname(audit.root), 'workflow-breakers.json')));
  return breaker;
}
