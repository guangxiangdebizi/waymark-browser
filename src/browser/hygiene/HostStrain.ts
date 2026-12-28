import { WaymarkError } from '../../errors.js';
import { SLOTS_BUSY } from '../engine/slotsBusy.js';
import { systemMemoryReader, type HostMemory } from './processMemory.js';

/** One stretch in which this computer gave Waymark no time although it was awake (#176). */
export interface Stall { from: number; to: number; /** Waymark's own work filled it: not the computer's doing. */ own: boolean }
/** What the computer lacked then. `unknown`: memory was not short; another program or the disk may have held it up. */
export interface StrainCause { cause: 'memory' | 'unknown'; hostAvailableMb?: number; hostTotalMb?: number }

/** After its last stall a computer counts as slow for this long. */
const RECENT_MS = 30_000;
/** A failure is the computer's doing when it took this much of the call, or this share of it. */
const LOST_MS = 2000, LOST_SHARE = 0.25;
const KEPT = 64;
/** Paging does not end within the second or two after which a busy engine is worth another try. */
const RETRY_MS = 5000;
/** Failures that a page or a browser without any computing time ends in. */
const SLOW_CODES: ReadonlySet<string> = new Set(['TIMEOUT', 'CONNECTION_LOST', 'BROWSER_DEGRADED', 'ENGINE_BUSY']);
/** An engine that is busy with the calls of others, or whose limit is reached. */
const OF_OTHERS: ReadonlySet<unknown> = new Set(['in_flight_opens', SLOTS_BUSY]);

/**
 * Knows when the computer itself was the reason that something took too long, so that a caller hears "this computer is
 * slow" and not "this page failed". Fed by the heartbeat of the lifecycle (LifecycleState.ts).
 */
export class HostStrain {
  private stalls: Stall[] = [];
  private reading: StrainCause = { cause: 'unknown' };
  /** Since when the next heartbeat is late, in ms; 0 while it is on time. */
  overdue: () => number = () => 0;

  constructor(
    private readonly options: { memoryHardRatio: number; retryAfterMs: number },
    private readonly memory: () => Promise<HostMemory> = systemMemoryReader().host,
    readonly now: () => number = () => performance.now()
  ) {}

  /** The heartbeat came `lostMs` late. Reads the memory at once: a minute later it says nothing about this moment. */
  async note(lostMs: number, own = false): Promise<StrainCause> {
    const to = this.now();
    this.stalls.push({ from: to - lostMs, to, own });
    if (this.stalls.length > KEPT) this.stalls.shift();
    const host = await this.memory().catch(() => undefined);
    if (!host) return this.reading = { cause: 'unknown' };
    const short = host.totalMb > 0 && 1 - host.availableMb / host.totalMb >= this.options.memoryHardRatio;
    return this.reading = { cause: short ? 'memory' : 'unknown', hostAvailableMb: host.availableMb, hostTotalMb: host.totalMb };
  }

  /** How much of the time since then the computer gave Waymark nothing. */
  lostSince(from: number): number {
    const now = this.now();
    const past = this.stalls.reduce((sum, stall) => sum + (stall.own ? 0 : Math.max(0, stall.to - Math.max(stall.from, from))), 0);
    return past + Math.min(this.overdue(), Math.max(0, now - from));
  }

  /** Whether the computer has been short of time or memory a moment ago. */
  get recent(): boolean { return this.lostSince(this.now() - RECENT_MS) >= LOST_MS; }

  /** Runs `work`; a failure that the computer caused says so. */
  async guard<T>(work: () => T): Promise<Awaited<T>> {
    const started = this.now();
    try { return await work(); }
    catch (error) { throw this.explain(error, started); }
  }

  explain(error: unknown, started: number): unknown {
    const code = error instanceof WaymarkError ? error.code : error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : '';
    if (!SLOW_CODES.has(code)) return error;
    const data = error instanceof WaymarkError ? error.data : {};
    // The caller set this limit itself and was told what had been sent; the calls of others are no sign of a slow computer.
    if (data.deadline === true || (code === 'ENGINE_BUSY' && OF_OTHERS.has(data.reason))) return error;
    const lost = this.lostSince(started), took = this.now() - started;
    if (!(lost >= LOST_MS || (lost > 0 && lost >= took * LOST_SHARE) || (code !== 'TIMEOUT' && this.recent))) return error;
    return this.error(Math.max(lost, this.lostSince(this.now() - RECENT_MS)), { ...data, failedAs: code }, (error as Error).message);
  }

  private error(lostMs: number, data: Record<string, unknown>, original: string): WaymarkError {
    const { cause, hostAvailableMb, hostTotalMb } = this.reading;
    const why = cause === 'memory' ? `Its memory is short: ${hostAvailableMb} MB of ${hostTotalMb} MB are free.` : 'Another program or the disk may be holding it up.';
    const taken = data.failedAs === 'ENGINE_BUSY' ? 'Nothing was sent.' : data.mayHaveTakenEffect === false ? 'The step was not sent.' : 'The step may or may not have taken effect: look at the page before you repeat it.';
    return new WaymarkError('HOST_STARVED',
      `This computer is too slow right now, so this says nothing about the page. It gave Waymark no time for ${(lostMs / 1000).toFixed(1)} s. ${why} ${taken} Wait, close other programs or work with fewer profiles at once. (${original})`,
      { ...data, retryAfter: Math.max(RETRY_MS, this.options.retryAfterMs), cause, lostMs: Math.round(lostMs), hostAvailableMb, hostTotalMb });
  }
}
