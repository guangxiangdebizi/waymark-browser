/**
 * The right to send input to something for a while (#106). One object for every surface: a browser profile that another
 * program drives over DevTools today, a desktop session later (#205). It answers three questions: who holds which
 * input, until when, and who may take it from the holder.
 */
export type InputSurface = { kind: 'profile'; profile: string } | { kind: 'desktop'; session: string };
export const INPUT_KINDS = ['pointer', 'keyboard', 'navigation', 'script', 'files'] as const;
export type InputKind = typeof INPUT_KINDS[number];

export interface InputHolder {
  /** The task the person sees, and with whose end the lease ends. */
  taskId: string;
  agent: string;
}

export interface InputLease {
  readonly id: string;
  readonly surface: InputSurface;
  readonly inputs: readonly InputKind[];
  readonly holder: InputHolder;
  readonly since: string;
  readonly until: string;
  /** Who may take the input at any moment without asking. The holder then waits; nobody else can take it before the lease ends. */
  readonly yieldsTo: readonly 'person'[];
}

/** Why a lease is over, for the holder and the ledger. */
export type LeaseEnd = 'returned' | 'expired' | 'task_ended' | 'holder_gone' | 'surface_gone' | 'restart';

export interface LeaseGrant { surface: InputSurface; inputs?: readonly InputKind[]; holder: InputHolder; ttlMs: number; id: string }

const keyOf = (surface: InputSurface): string => surface.kind === 'profile' ? `profile:${surface.profile}` : `desktop:${surface.session}`;

/** One holder per surface. A lease ends once, whatever ends it, and says so to whoever granted it. */
export class InputLeases {
  private readonly held = new Map<string, { lease: InputLease; timer: NodeJS.Timeout; ended: (why: LeaseEnd) => void }>();
  constructor(private readonly now: () => number = Date.now) {}

  of(surface: InputSurface): InputLease | undefined { return this.held.get(keyOf(surface))?.lease; }
  get(id: string): InputLease | undefined { return this.list().find(lease => lease.id === id); }
  list(): InputLease[] { return [...this.held.values()].map(({ lease }) => lease); }

  /** Undefined: somebody else holds this surface; `of` says who. */
  grant({ surface, inputs = INPUT_KINDS, holder, ttlMs, id }: LeaseGrant, ended: (why: LeaseEnd) => void): InputLease | undefined {
    const key = keyOf(surface), since = this.now();
    if (this.held.has(key)) return undefined;
    const lease: InputLease = { id, surface, inputs, holder, since: new Date(since).toISOString(), until: new Date(since + ttlMs).toISOString(), yieldsTo: ['person'] };
    const timer = setTimeout(() => this.end(id, 'expired'), ttlMs);
    timer.unref();
    this.held.set(key, { lease, timer, ended });
    return lease;
  }

  end(id: string, why: LeaseEnd): boolean {
    const found = [...this.held].find(([, { lease }]) => lease.id === id);
    if (!found) return false;
    const [key, { timer, ended }] = found;
    clearTimeout(timer);
    this.held.delete(key);
    ended(why);
    return true;
  }
}
