import type { AuditLog } from '../audit/AuditLog.js';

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

  constructor(private readonly audit: AuditLog, private readonly now: () => number = () => Date.now()) {}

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
    if (open) return { allowed: false, reason: `Circuit breaker open: ${open.reason}`, writesLastHour };
    if (maxWritesPerHour !== undefined && writesLastHour >= maxWritesPerHour) {
      return { allowed: false, reason: `Hourly write cap reached (${writesLastHour}/${maxWritesPerHour})`, writesLastHour };
    }
    return { allowed: true, writesLastHour };
  }

  recordWrite(profile: string): number {
    const recent = this.pruneWrites(profile);
    recent.push(this.now());
    return recent.length;
  }

  trip(profile: string, reason: string, signals: string[] = []): BreakerSnapshot {
    const trippedAt = new Date(this.now()).toISOString();
    this.openStates.set(profile, { reason, signals, trippedAt });
    this.audit.record({ profile, action: 'ecosystem.breaker_tripped', status: 'warning', detail: { reason, signals } });
    return this.statusFor(profile);
  }

  reset(profile: string): BreakerSnapshot {
    const had = this.openStates.delete(profile);
    if (had) this.audit.record({ profile, action: 'ecosystem.breaker_reset', status: 'info' });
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
