import { DEFAULT_SAFETY, type SafetyOptions } from '../../core/safetyTypes.js';
import { WaymarkError } from '../../errors.js';
import { hasTargetQuery, mergeTargetQuery } from '../perception/isolatedTarget.js';
import type { ActOn } from '../session/actTypes.js';

interface WriteEntry {
  sig: string;
  progressed: boolean;
  stateFingerprint: string;
  at: number;
}

interface Bucket {
  history: WriteEntry[];
  noProgressStreak: number;
  lastSig?: string;
  /** The document the last recorded write ended in. The streak counts writes that left that document as it was. */
  documentId?: string;
}

export interface LoopCheckOutcome {
  warning?: string;
  streak: number;
  wouldHalt: boolean;
}

/** Points and distances are part of what a step does: clicking around a canvas is not one click repeated. */
function geometryOf(input: ActOn): string {
  const near = (n: number | undefined) => Math.round((n ?? 0) / 12);
  const button = input.button === 'right' ? '^right' : '', point = input.offset ?? input.at;
  if (point) return `${button}@${near(point.x)},${near(point.y)}`;
  return input.kind === 'scroll' && (input.dx !== undefined || input.dy !== undefined) ? `@${near(input.dx)},${near(input.dy)}` : button;
}

/**
 * Progress-aware loop guard keyed by (sessionKey x pageId).
 * - Read-only calls never clear write history.
 * - Legitimate repeated pagination/scrolling with real progress never false-positives.
 * - A new document starts a new no-progress streak; the history stays, so cycles across pages are still found.
 * - Halts consecutive no-progress repeats AND A-B-A-B state-returning oscillation cycles.
 */
export class LoopGuard {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly getConfig: () => Required<SafetyOptions>) {}

  bucketKey(sessionKey: string | undefined, pageId: number): string {
    return `${sessionKey ?? 'anon'}\0${pageId}`;
  }

  signatureOf(input: ActOn): string {
    const where = geometryOf(input);
    if (input.ref) return `${input.kind}:ref:${input.ref}:${input.key ?? ''}:${input.direction ?? ''}${where}`;
    if (hasTargetQuery(input)) {
      const q = mergeTargetQuery(input);
      return `${input.kind}:q:${q.selector ?? ''}|${q.text ?? ''}|${q.role ?? ''}|${q.name ?? ''}|${q.nth ?? ''}${where}`;
    }
    if (input.kind === 'scroll') return `scroll:${input.direction ?? 'down'}:${input.amount ?? 0}${where}`;
    if (input.kind === 'drag' && typeof input.to === 'object') {
      return `drag:${Math.round(input.to.x / 12)},${Math.round(input.to.y / 12)}`;
    }
    return `${input.kind}:${input.key ?? ''}:${(input.value ?? '').slice(0, 32)}${where}`;
  }

  /** Repeats counted in another document say nothing about this one. An unknown document changes nothing. */
  private streakIn(bucket: Bucket, documentId: string | undefined): number {
    return documentId !== undefined && bucket.documentId !== undefined && bucket.documentId !== documentId ? 0 : bucket.noProgressStreak;
  }

  peek(bucketKey: string, sig: string, documentId?: string): LoopCheckOutcome {
    const cfg = this.getConfig();
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return { streak: 0, wouldHalt: false };
    const nextStreak = this.streakIn(bucket, documentId);
    const osc = this.oscillationCount(bucket.history, sig);
    const wouldHalt = nextStreak >= cfg.loopHaltAt || osc >= cfg.maxOscillations;
    const warning = wouldHalt
      ? `Loop guard would halt (${osc >= cfg.maxOscillations ? `${osc} A-B oscillation cycles` : `${nextStreak} consecutive no-progress writes`}).`
      : nextStreak >= cfg.loopWarnAt
        ? `Possible loop: ${nextStreak} consecutive write actions produced no observable page change.`
        : undefined;
    return { warning, streak: nextStreak, wouldHalt };
  }

  checkBefore(bucketKey: string, input: ActOn, pageId: number, documentId?: string): { warning?: string } {
    if (input.kind === 'guide' || input.kind === 'copy') return {};
    const cfg = this.getConfig();
    if (cfg.mode === 'off') return {};
    const sig = this.signatureOf(input);
    const bucket = this.buckets.get(bucketKey);
    if (!bucket) return {};
    bucket.noProgressStreak = this.streakIn(bucket, documentId);
    const osc = this.oscillationCount(bucket.history, sig);
    if (osc >= cfg.maxOscillations) {
      throw new WaymarkError(
        'LOOP_DETECTED',
        `Detected ${osc} repeating state-returning A-B action cycles on page ${pageId}; inspect the page or change strategy.`,
        { page: pageId, kind: input.kind, reason: 'oscillation', cycles: osc, streak: bucket.noProgressStreak }
      );
    }
    if (bucket.noProgressStreak >= cfg.loopHaltAt && bucket.lastSig === sig) {
      throw new WaymarkError(
        'LOOP_DETECTED',
        `Action "${input.kind}" repeated ${bucket.noProgressStreak} times with no observable progress on page ${pageId}.`,
        { page: pageId, kind: input.kind, reason: 'no_progress', streak: bucket.noProgressStreak }
      );
    }
    if (bucket.noProgressStreak >= cfg.loopWarnAt) {
      return { warning: `LoopGuard warning: ${bucket.noProgressStreak} consecutive actions produced no visible page progress.` };
    }
    return {};
  }

  recordOutcome(bucketKey: string, input: ActOn, progressed: boolean, stateFingerprint: string, documentId?: string): { warning?: string; streak: number } {
    if (input.kind === 'guide' || input.kind === 'copy') return { streak: 0 };
    const cfg = this.getConfig();
    const sig = this.signatureOf(input);
    const bucket: Bucket = this.buckets.get(bucketKey) ?? { history: [], noProgressStreak: 0 };
    bucket.history.push({ sig, progressed, stateFingerprint, at: Date.now() });
    while (bucket.history.length > cfg.loopWindow) bucket.history.shift();
    if (progressed) {
      bucket.noProgressStreak = 0;
    } else {
      bucket.noProgressStreak = bucket.lastSig === sig ? bucket.noProgressStreak + 1 : 1;
    }
    bucket.lastSig = sig;
    bucket.documentId = documentId;
    this.buckets.set(bucketKey, bucket);
    const warning = bucket.noProgressStreak >= cfg.loopWarnAt
      ? `LoopGuard: ${bucket.noProgressStreak} consecutive "${input.kind}" steps made no observable change (halts at ${cfg.loopHaltAt}).`
      : undefined;
    return { warning, streak: bucket.noProgressStreak };
  }

  streakOf(bucketKey: string): number {
    return this.buckets.get(bucketKey)?.noProgressStreak ?? 0;
  }

  resetPage(pageId: number): void {
    const suffix = `\0${pageId}`;
    for (const k of [...this.buckets.keys()]) if (k.endsWith(suffix)) this.buckets.delete(k);
  }

  resetAll(): void {
    this.buckets.clear();
  }

  private oscillationCount(history: WriteEntry[], nextSig: string): number {
    if (history.length < 4) return 0;
    const prevA = history[history.length - 2];
    const prevB = history[history.length - 1];
    if (prevA.sig !== nextSig || prevA.sig === prevB.sig) return 0;
    let cycles = 1;
    for (let i = history.length - 4; i >= 0; i -= 2) {
      const a = history[i], b = history[i + 1];
      if (a.sig === prevA.sig && b.sig === prevB.sig && a.stateFingerprint === prevA.stateFingerprint && b.stateFingerprint === prevB.stateFingerprint) {
        cycles++;
      } else {
        break;
      }
    }
    return cycles;
  }
}

export function computeEffectiveProgress(
  before: { url: string; scrollY: number; scrollX: number; scrollH: number; textHash: string },
  after: { url: string; scrollY: number; scrollX: number; scrollH: number; textHash: string },
  opts: { openedCount: number; hasSnapshotDelta: boolean }
): boolean {
  if (opts.openedCount > 0 || opts.hasSnapshotDelta) return true;
  // A document that is new and says the same as the one before is the same page loaded again, which is no progress (#133).
  if (before.url !== after.url) return true;
  if (Math.abs(after.scrollY - before.scrollY) >= 4 || Math.abs(after.scrollX - before.scrollX) >= 4) return true;
  if (Math.abs(after.scrollH - before.scrollH) >= 8) return true;
  if (before.textHash && after.textHash && before.textHash !== after.textHash) return true;
  return false;
}
