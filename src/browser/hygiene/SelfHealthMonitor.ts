import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { HygieneSettings } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { HostStrain } from './HostStrain.js';

/** One process of the browser, as Electron's app.getAppMetrics() reports it. */
export interface ProcessMetric { type: string; pid?: number; memory?: { workingSetSize?: number; privateBytes?: number } }
export type AppMetricsProvider = () => ProcessMetric[];
export type EngineIntent = 'open' | 'navigate' | 'act' | 'read';
export interface LagSummary { p50: number; p90: number; max: number }

/** The newest `capacity` samples of a measurement, none older than `windowMs`, for percentiles that follow the present, not the whole run. */
export class RingBuffer {
  private readonly samples: Array<{ value: number; at: number }> = [];
  private next = 0;
  constructor(private readonly capacity = 128, private readonly windowMs = Infinity, private readonly now: () => number = () => performance.now()) {}
  push(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.samples[this.next] = { value, at: this.now() };
    this.next = (this.next + 1) % this.capacity;
  }
  get size(): number { return this.samples.length; }
  percentile(q: number): number {
    const from = this.now() - this.windowMs, sorted = this.samples.filter(({ at }) => at >= from).map(({ value }) => value).sort((a, b) => a - b);
    if (!sorted.length) return 0;
    return round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]);
  }
}

const round = (ms: number) => Math.round(ms * 10) / 10;
const LAG_WINDOW_MS = 10000;
/**
 * How long a DevTools round trip says something about now: two of the regular looks at a browser. A tab that is refused
 * takes no new measurement, so without an end one slow answer kept refusing for minutes after the computer was quick again (#308).
 */
export const RTT_WINDOW_MS = 30_000;
/** The histogram samples a timer of this period; what it reports includes the period itself, which is not lag. */
const RESOLUTION_MS = 20;
const SESSION_LIMIT = 200;

/**
 * How well the engine keeps up (issue #11): event-loop lag of this process, DevTools round trips, tab-open latency
 * (overall and per session), and how many opens are in flight. assertEngineReady() turns overload into a fast typed
 * ENGINE_BUSY refusal with retryAfter instead of a call that stalls until its 45 s timeout.
 */
export class SelfHealthMonitor {
  private histogram?: IntervalHistogram;
  private window?: ReturnType<typeof setInterval>;
  private previous: LagSummary = { p50: 0, p90: 0, max: 0 };
  private readonly cdp: RingBuffer;
  private readonly opens = new RingBuffer();
  private readonly sessions = new Map<string, RingBuffer>();
  private overload?: string;
  readonly strain: HostStrain;
  inFlightOpens = 0;
  private navCounts: () => { inFlight: number; queued: number } = () => ({ inFlight: 0, queued: 0 });

  constructor(readonly thresholds: HygieneSettings, readonly getAppMetrics?: AppMetricsProvider, now?: () => number) {
    this.cdp = new RingBuffer(128, RTT_WINDOW_MS, now);
    this.strain = new HostStrain({ memoryHardRatio: thresholds.memoryHardRatio, retryAfterMs: thresholds.busyRetryAfterMs });
  }

  bindNavigationCounts(provider: () => { inFlight: number; queued: number }): void {
    this.navCounts = provider;
  }

  get inFlightNavigations(): number { return this.navCounts().inFlight; }
  get queuedNavigations(): number { return this.navCounts().queued; }

  start(): void {
    if (this.histogram) return;
    this.histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
    this.histogram.enable();
    // A rolling window: the last ten seconds count, a stall an hour ago does not.
    this.window = setInterval(() => {
      if (!this.histogram || this.histogram.count < 10) return;
      this.previous = this.summarize(this.histogram);
      this.histogram.reset();
    }, LAG_WINDOW_MS);
    this.window.unref?.();
  }

  close(): void {
    clearInterval(this.window);
    this.histogram?.disable();
    this.histogram = undefined;
  }

  /** Forget what was measured so far: the machine slept, and the gap is not load. */
  resetLag(): void {
    this.histogram?.reset();
    this.previous = { p50: 0, p90: 0, max: 0 };
  }

  private summarize(histogram: IntervalHistogram): LagSummary {
    const ms = (ns: number) => round(Math.max(0, ns / 1e6 - RESOLUTION_MS));
    return { p50: ms(histogram.percentile(50)), p90: ms(histogram.percentile(90)), max: ms(histogram.max) };
  }

  eventLoopLagMs(): LagSummary {
    const histogram = this.histogram;
    if (!histogram || histogram.count < 10) return { ...this.previous };
    return this.summarize(histogram);
  }

  recordCdpRtt(ms: number): void { this.cdp.push(ms); }
  cdpRttP90Ms(): number { return this.cdp.percentile(0.9); }

  recordOpenLatency(sessionKey: string | undefined, ms: number): void {
    this.opens.push(ms);
    if (!sessionKey) return;
    let ring = this.sessions.get(sessionKey);
    if (!ring) {
      if (this.sessions.size >= SESSION_LIMIT) this.sessions.delete(this.sessions.keys().next().value!);
      ring = new RingBuffer();
      this.sessions.set(sessionKey, ring);
    }
    ring.push(ms);
  }
  openP90Ms(): number { return this.opens.percentile(0.9); }
  perSessionOpenP90Ms(): Record<string, number> {
    return Object.fromEntries([...this.sessions].map(([key, ring]) => [key, ring.percentile(0.9)]));
  }

  /** Count one tab open as in flight; call the returned function when it ends, however it ends. */
  beginOpen(): () => void {
    this.inFlightOpens++;
    let done = false;
    return () => { if (!done) { done = true; this.inFlightOpens--; } };
  }

  /** Mark the engine overloaded from outside (a shard restarting, an operator), or clear it with undefined. */
  setOverloaded(reason: string | undefined): void { this.overload = reason; }

  busyReason(intent: EngineIntent): string | undefined {
    const t = this.thresholds;
    if (this.overload) return this.overload;
    // The navigation gate already queues opens fairly; a hard open cap (0 = off) refuses before that queue (#19).
    if (intent === 'open' && t.maxInFlightOpens > 0 && this.inFlightOpens >= t.maxInFlightOpens) return 'in_flight_opens';
    if (intent !== 'open' && intent !== 'navigate') return undefined;
    if (this.eventLoopLagMs().p90 > t.maxEventLoopLagMs) return 'event_loop_lag';
    if (this.cdpRttP90Ms() > t.maxCdpRttP90Ms) return 'cdp_rtt';
    return undefined;
  }

  /** Throws ENGINE_BUSY at once when the engine is over its limits; tabs.close, tabs.list and /api/health never call it. */
  assertEngineReady(intent: EngineIntent): void {
    const reason = this.busyReason(intent);
    if (!reason) return;
    const busy = new WaymarkError('ENGINE_BUSY', 'Waymark engine is busy or overloaded; retry after backoff.', {
      retryAfter: this.thresholds.busyRetryAfterMs, reason, intent, inFlightOpens: this.inFlightOpens,
      inFlightNavigations: this.inFlightNavigations, queuedNavigations: this.queuedNavigations,
      eventLoopLagP90Ms: this.eventLoopLagMs().p90, cdpRttP90Ms: this.cdpRttP90Ms()
    });
    throw this.strain.explain(busy, this.strain.now());
  }

  /** Electron's own process list when the shell provides it, otherwise undefined (see ResourceReconciler.census). */
  appMetrics(): ProcessMetric[] | undefined {
    if (!this.getAppMetrics) return undefined;
    try { return this.getAppMetrics(); } catch { return undefined; }
  }
}
