import type { CapabilityManifest } from '../../core/options.js';
import type {
  CadenceOutcomeInput, CadencePhase, CadencePlan, CadencePlanInput, CadenceProfileState, ReadOutcomeKind, SessionCadenceOptions
} from '../../core/readTypes.js';
export type { CadenceOutcomeInput, CadencePlan, CadencePlanInput, CadenceProfileState, SessionCadenceOptions };

/** The session.cadence slot (issue #13): a policy provider that paces bulk reading, per site and exit. */
export interface SessionCadence {
  readonly manifest: CapabilityManifest;
  planCadence(input: CadencePlanInput): CadencePlan | Promise<CadencePlan>;
  recordOutcome(input: CadenceOutcomeInput): void | Promise<void>;
  profileState?(profile: string): CadenceProfileState | undefined;
  invoke(input: CadencePlanInput): Promise<CadencePlan>;
  close?(): Promise<void>;
}

export const DEFAULT_CADENCE: Readonly<Required<SessionCadenceOptions>> = Object.freeze<Required<SessionCadenceOptions>>({
  tempo: 1, pagesPerHourBudget: 120,
  dwellBaseMs: 4000, dwellPer100CharsMs: 900, dwellMinMs: 1500, dwellMaxMs: 90000,
  pickMs: [600, 2400], restEveryPages: [12, 20], restMs: [30000, 120000], awayEveryPages: [60, 90], awayMs: [300000, 900000],
  challengePenalty: 0.35, minSpeedFactor: 0.2, recoveryStep: 0.05, windowSize: 20, enforce: 'advise'
});

/** Outcomes that mean the site is pushing back on the pace. */
const PUSHBACK: ReadonlySet<ReadOutcomeKind> = new Set(['challenge', 'login_wall']);
/** Clocks kept at once; the one not used for longest goes first. */
const MAX_CLOCKS = 500;

interface Clock {
  speedFactor: number;
  cleanStreak: number;
  pagesRead: number;
  window: ReadOutcomeKind[];
  nextRestAt: number;
  nextAwayAt: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** browser.cadence with its defaults; a mistake names the setting. */
export function cadenceOptions(input: SessionCadenceOptions = {}): Required<SessionCadenceOptions> {
  const options = { ...DEFAULT_CADENCE, ...input } as Required<SessionCadenceOptions>;
  const positive = (key: keyof SessionCadenceOptions, value: number) => { if (!Number.isFinite(value) || value <= 0) throw new Error(`browser.cadence.${key}: expected a positive number`); };
  for (const key of ['tempo', 'pagesPerHourBudget', 'dwellBaseMs', 'dwellMinMs', 'dwellMaxMs', 'windowSize'] as const) positive(key, options[key]);
  for (const key of ['pickMs', 'restEveryPages', 'restMs', 'awayEveryPages', 'awayMs'] as const) {
    const [min, max] = options[key] ?? [];
    if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < min) throw new Error(`browser.cadence.${key}: expected [min, max]`);
  }
  if (!(options.challengePenalty >= 0 && options.challengePenalty < 1)) throw new Error('browser.cadence.challengePenalty: expected a number from 0 to below 1');
  if (!(options.minSpeedFactor > 0 && options.minSpeedFactor <= 1)) throw new Error('browser.cadence.minSpeedFactor: expected a number above 0 and at most 1');
  if (!(options.recoveryStep >= 0 && options.recoveryStep <= 1)) throw new Error('browser.cadence.recoveryStep: expected a number from 0 to 1');
  if (!['advise', 'refuse'].includes(options.enforce)) throw new Error('browser.cadence.enforce: expected advise or refuse');
  return options;
}

/**
 * Default session.cadence provider. Each site keeps a clock of its own for each exit (#135): a sliding window of read
 * outcomes, the streak of clean reads, a page counter for its rest and away breaks, and a speed factor (1.0, down to
 * minSpeedFactor). A challenge or login wall slows that clock multiplicatively; each clean read lets it recover a step.
 * Profiles behind one exit share it, because the site sees their sum. A caller that names no site gets one clock per
 * profile, as before. How much a site gets at most is not decided here but by the visits kept in src/schedules/ledger.ts.
 */
export class AdaptiveSessionCadence implements SessionCadence {
  readonly manifest: CapabilityManifest = {
    id: 'session.cadence.adaptive', version: '1.1.0', kind: 'policy', runtime: 'node', dataEgress: 'local-only',
    description: 'Adaptive reading cadence per site and exit: dwell by text length, pick/rest/away phases, slows down where challenges are met'
  };
  private readonly options: Required<SessionCadenceOptions>;
  private readonly clocks = new Map<string, Clock>();
  /** The clock each profile used last, for profileState. */
  private readonly latest = new Map<string, string>();

  constructor(options: SessionCadenceOptions = {}, private readonly random: () => number = Math.random) {
    this.options = cadenceOptions(options);
  }

  private between([min, max]: [number, number]): number { return min + (max - min) * this.random(); }

  private state({ profile, site, exit }: Pick<CadencePlanInput, 'profile' | 'site' | 'exit'>): Clock {
    const key = site && exit ? JSON.stringify([site, exit]) : profile;
    this.latest.set(profile, key);
    let state = this.clocks.get(key);
    if (state) this.clocks.delete(key);
    else {
      state = { speedFactor: 1, cleanStreak: 0, pagesRead: 0, window: [], nextRestAt: 0, nextAwayAt: 0 };
      state.nextRestAt = Math.round(this.between(this.options.restEveryPages));
      state.nextAwayAt = Math.round(this.between(this.options.awayEveryPages));
    }
    this.clocks.set(key, state);
    if (this.clocks.size > MAX_CLOCKS) this.clocks.delete(this.clocks.keys().next().value!);
    return state;
  }

  recordOutcome(input: CadenceOutcomeInput): void {
    const { outcome } = input, state = this.state(input), options = this.options;
    state.window.push(outcome);
    if (state.window.length > options.windowSize) state.window.shift();
    if (outcome !== 'network') state.pagesRead++;
    if (PUSHBACK.has(outcome)) {
      state.speedFactor = round2(Math.max(options.minSpeedFactor, state.speedFactor * (1 - options.challengePenalty)));
      state.cleanStreak = 0;
    } else if (outcome === 'content') {
      state.cleanStreak++;
      state.speedFactor = round2(Math.min(1, state.speedFactor + options.recoveryStep));
    }
  }

  planCadence(input: CadencePlanInput): CadencePlan {
    const { profile, textLength, outcome, site } = input, state = this.state(input), options = this.options;
    const speed = state.speedFactor, pace = options.tempo * speed;
    const effectivePagesPerHour = round2(options.pagesPerHourBudget * options.tempo * speed);
    const budgetGapMs = 3_600_000 / Math.max(0.01, effectivePagesPerHour);
    const reading = outcome === 'content' || outcome === 'media_only' ? clamp(options.dwellBaseMs + options.dwellPer100CharsMs * Math.max(0, textLength) / 100, options.dwellMinMs, options.dwellMaxMs) : options.dwellMinMs;
    const dwellMs = Math.round(reading / pace);
    const pickMs = this.between(options.pickMs) / pace;
    let phase: CadencePhase = outcome === 'content' ? 'dwell' : 'pick';
    let breakMs = 0;
    if (state.pagesRead >= state.nextAwayAt) {
      phase = 'away'; breakMs = this.between(options.awayMs) / speed;
      state.nextAwayAt = state.pagesRead + Math.round(this.between(options.awayEveryPages));
      state.nextRestAt = state.pagesRead + Math.round(this.between(options.restEveryPages));
    } else if (state.pagesRead >= state.nextRestAt) {
      phase = 'rest'; breakMs = this.between(options.restMs) / speed;
      state.nextRestAt = state.pagesRead + Math.round(this.between(options.restEveryPages));
    }
    const nextDelayMs = Math.round(Math.max(budgetGapMs, dwellMs + pickMs) + breakMs);
    return { profile, phase, dwellMs, nextDelayMs, effectivePagesPerHour, speedFactor: speed, pagesRead: state.pagesRead, ...(site ? { site } : {}) };
  }

  /** The clock of the site the profile read last. */
  profileState(profile: string): CadenceProfileState | undefined {
    const state = this.clocks.get(this.latest.get(profile) ?? profile);
    if (!state) return undefined;
    const recent: CadenceProfileState['recent'] = {};
    for (const outcome of state.window) recent[outcome] = (recent[outcome] ?? 0) + 1;
    return { profile, speedFactor: state.speedFactor, cleanStreak: state.cleanStreak, pagesRead: state.pagesRead, recent, effectivePagesPerHour: round2(this.options.pagesPerHourBudget * this.options.tempo * state.speedFactor) };
  }

  async invoke(input: CadencePlanInput): Promise<CadencePlan> { return this.planCadence(input); }
}
