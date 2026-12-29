import type { AuditEvent } from './AuditEvent.js';
import { LedgerWindow } from './ledgerRead.js';

/** What following needs of the ledger (AuditLog). */
export interface FollowedLedger {
  latestSequence(): number;
  /** The newest entries, oldest first, which are in memory. */
  tail(): readonly AuditEvent[];
  /** Puts everything from `since` on into the window. */
  fill(window: LedgerWindow, since: string, having?: string): Promise<void>;
}

/** So many are followed at a time, each until nobody has asked for it for this long. */
const FOLLOWED = 4, IDLE_MS = 60_000;
/** Some 50 MB of entries. Whoever asks for more has them read anew each time. */
const LARGE = 20_000;

interface Followed { window: LedgerWindow; /** Up to which entry it is complete. */ upTo: number; filled: Promise<void>; timer?: NodeJS.Timeout }

/**
 * Entries that are asked for again and again, as those of a task are while somebody looks at it: the files are gone
 * through once, and what was recorded since then comes from memory.
 */
export class LedgerFollower {
  private readonly followed = new Map<string, Followed>();

  constructor(private readonly ledger: FollowedLedger) {}

  /** As AuditLog.read. `key` names what is asked for. */
  async entries(key: string, since: string, filter: (event: AuditEvent) => boolean, having?: string): Promise<AuditEvent[]> {
    const one = this.open(key, since, filter, having);
    try { await one.filled; } catch (error) { this.drop(key, one); throw error; }
    const whole = this.reaches(one.upTo);
    for (const entry of this.ledger.tail()) if (entry.sequence > one.upTo) one.window.push(entry.screenshot ? entry : { ...entry });
    one.upTo = this.ledger.latestSequence();
    const entries = [...one.window.events];
    if (!whole || entries.length > LARGE) this.drop(key, one);
    clearTimeout(one.timer);
    if (this.followed.get(key) === one) (one.timer = setTimeout(() => this.drop(key, one), IDLE_MS)).unref();
    return entries;
  }

  /** What was removed from the ledger is not held here either. */
  clear(): void { for (const [key, one] of [...this.followed]) this.drop(key, one); }

  private open(key: string, since: string, filter: (event: AuditEvent) => boolean, having?: string): Followed {
    let one = this.followed.get(key);
    if (!one || !this.reaches(one.upTo)) {
      if (one) this.drop(key, one);
      const window = new LedgerWindow(since, filter);
      one = { window, upTo: this.ledger.latestSequence(), filled: this.ledger.fill(window, since, having) };
    }
    // The one asked for last goes to the end, and the first one makes room.
    this.followed.delete(key);
    this.followed.set(key, one);
    const [[oldest, first]] = this.followed;
    if (this.followed.size > FOLLOWED) this.drop(oldest, first);
    return one;
  }

  /** Whether memory has every entry after this one. */
  private reaches(sequence: number): boolean {
    const [first] = this.ledger.tail();
    return first ? first.sequence <= sequence + 1 : this.ledger.latestSequence() === sequence;
  }

  private drop(key: string, one: Followed): void { clearTimeout(one.timer); if (this.followed.get(key) === one) this.followed.delete(key); }
}
