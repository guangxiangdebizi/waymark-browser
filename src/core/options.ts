import type { Page } from 'playwright-core';
import type { IdentityRule, SessionCadenceOptions } from './readTypes.js';
export type { IdentityRule, SessionCadenceOptions };

export type CapabilityKind =
  | 'perception'
  | 'action'
  | 'challenge'
  | 'security'
  | 'recovery'
  | 'audit'
  | 'discriminator'
  | 'policy';

export interface CapabilityManifest {
  id: string;
  version: string;
  kind: CapabilityKind;
  runtime: 'node' | 'python' | 'external-process';
  dataEgress: 'local-only' | 'remote';
  description: string;
}

export interface CapabilityProvider<I = unknown, O = unknown> {
  manifest: CapabilityManifest;
  invoke(input: I): Promise<O>;
  health?(): Promise<{ ok: boolean; detail?: string }>;
  close?(): Promise<void>;
}

export type EngineKind = 'auto' | 'electron' | 'chrome' | 'edge' | 'chromium' | 'firefox';
export type ConcreteEngine = Exclude<EngineKind, 'auto'>;
export const ENGINE_KINDS: readonly EngineKind[] = ['auto', 'electron', 'chrome', 'edge', 'chromium', 'firefox'];
export interface EngineRule { match: string | string[]; engine: ConcreteEngine }

export interface CookieReuseOptions {
  autoReuse?: 'off' | 'allowlist' | 'auto';
  autoReuseDomains?: string[];
  autoReuseBrowsers?: string[];
  anonymous?: boolean;
}

export interface ProfileOptions {
  label?: string;
  color?: string;
  userDataDir?: string;
  proxy?: string;
  engine?: EngineKind;
  cookies?: CookieReuseOptions;
  /** Per-profile typing speed tier or custom typing cadence parameters. */
  typing?: TypingSpeedTier | Partial<TypingCadenceOptions>;
}

export interface ProxyRule { match: string | string[]; server: string }
export interface ProxyOptions {
  default?: string;
  rules?: ProxyRule[];
}

export interface PacingContext {
  kind: string;
  sinceObservedMs: number;
  shownLines: number;
  commit: boolean;
  index?: number;
}

export interface PacingModel {
  readonly manifest: CapabilityManifest;
  delay(context: PacingContext): number | Promise<number>;
  invoke(context: PacingContext): Promise<number>;
  close?(): Promise<void>;
}

export interface PacingOptions {
  reactionMs: Record<string, number>;
  reactionSpread: number;
  readPerLineMs: number;
  readCapMs: number;
  commitMs: [number, number];
  fieldGapMs: number;
}

export const DEFAULT_PACING: PacingOptions = {
  reactionMs: { click: 850, hover: 600, fill: 1000, type: 950, select: 1000, press: 450, scroll: 550, paste: 900, copy: 700, navigate: 700 },
  reactionSpread: 0.35,
  readPerLineMs: 90,
  readCapMs: 2200,
  commitMs: [300, 900],
  fieldGapMs: 520
};

export function clampDelay(ms: unknown): number {
  return Number.isFinite(ms) ? Math.max(0, Math.min(8000, Number(ms))) : 0;
}

export const TYPING_SPEED_TIERS = ['slow', 'normal', 'fast', 'burst-paste', 'instant'] as const;
export type TypingSpeedTier = typeof TYPING_SPEED_TIERS[number];

export interface TypingSiteRule {
  site: string;
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
}

export interface TypingOptions {
  dwellMedianMs: number;
  dwellSpread: number;
  gapMedianMs: number;
  gapSpread: number;
  wordPauseMs: [number, number];
  thinkPauseChance: number;
  thinkPauseMs: [number, number];
  typoChance: number;
}

export interface TypingCadenceOptions extends TypingOptions {
  tier?: TypingSpeedTier;
  burstLength?: [number, number];
  burstFactor?: number;
  punctuationPauseMultiplier?: number;
  newlinePauseMultiplier?: number;
  chunkSize?: [number, number];
  chunkPauseMs?: [number, number];
  tailChars?: [number, number];
  allowRichTextTypos?: boolean;
  siteRules?: TypingSiteRule[];
}

export type TypingStep =
  | { kind: 'key'; char: string; dwellMs: number; gapMs: number }
  | { kind: 'typo'; wrong: string; char: string; dwellMs: number; gapMs: number; backspaceGapMs?: number }
  | { kind: 'insert'; text: string; pauseMs: number }
  | { kind: 'newline'; pauseMs: number };

export interface TypingPlanRequest {
  text: string;
  textLength: number;
  speed: TypingSpeedTier;
  profile?: string;
  url?: string;
  isContentEditable?: boolean;
}

export interface TypingModel {
  manifest: { id: string; version?: string; description?: string; runtime?: CapabilityManifest['runtime'] };
  planTyping(request: TypingPlanRequest): TypingStep[] | Partial<TypingCadenceOptions> | Promise<TypingStep[] | Partial<TypingCadenceOptions>>;
  close?(): Promise<void>;
}

export interface KeyboardContext {
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
  profile?: string;
  url?: string;
  isContentEditable?: boolean;
  ensureFocus?: () => Promise<void>;
  newlineKey?: () => Promise<'Enter' | 'Shift+Enter'>;
}

export interface KeyboardInput extends KeyboardContext { page: Page; text: string }

export interface KeyboardActor {
  readonly manifest: CapabilityManifest;
  type(page: Page, text: string, context?: KeyboardContext): Promise<void>;
  invoke(input: KeyboardInput): Promise<void>;
  close?(): Promise<void>;
}

export const DEFAULT_TYPING: TypingOptions = {
  dwellMedianMs: 105, dwellSpread: 0.33,
  gapMedianMs: 120, gapSpread: 0.45,
  wordPauseMs: [60, 260],
  thinkPauseChance: 0.03, thinkPauseMs: [350, 1100],
  typoChance: 0.02
};

export interface PointerInput { page: Page; x: number; y: number; signal?: AbortSignal }

export interface PointerActor {
  readonly manifest: CapabilityManifest;
  invoke(input: PointerInput): Promise<void>;
  move(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void>;
  position?(page: Page): { x: number; y: number } | undefined;
  place?(page: Page, point: { x: number; y: number }): void;
  close?(): Promise<void>;
}

export interface TrajectoryPoint { x: number; y: number; dt?: number }

export interface TrajectoryRequest {
  from: { x: number; y: number };
  to: { x: number; y: number };
  viewport?: { width: number; height: number };
  purpose: 'click' | 'hover' | 'ambient';
}

export interface TrajectoryModel {
  manifest: { id: string; version?: string; description?: string; runtime?: CapabilityManifest['runtime'] };
  trajectory(request: TrajectoryRequest): TrajectoryPoint[] | Promise<TrajectoryPoint[]>;
  pressMs?(): number;
  close?(): Promise<void>;
}

export interface Rect { x: number; y: number; width: number; height: number }

export interface IdleScene {
  viewport: { width: number; height: number };
  pointer: { x: number; y: number };
  sinceAgentMs: number;
  scroll: { y: number; maxY: number };
  allow: { click: boolean; scroll: boolean; visit: boolean; reason?: string };
  spots: Array<{ x: number; y: number }>;
  text: Rect[];
  fresh: Rect[];
  links: Rect[];
}

export type IdleStep =
  | { type: 'move'; x: number; y: number }
  | { type: 'pause'; ms: number }
  | { type: 'click'; x: number; y: number }
  | { type: 'scroll'; dy: number }
  | { type: 'visit'; link: number; dwellMs: number };


export interface ContentScoreInput { url?: string; text: string; title?: string; topic?: string; action?: string }
export interface ContentScoreResult { quality: number; humanLikeness: number; relevance: number; allowAction: boolean; reasons: string[] }
export interface ContentDiscriminator {
  readonly manifest: CapabilityManifest;
  scoreContent(input: ContentScoreInput): ContentScoreResult | Promise<ContentScoreResult>;
  invoke(input: ContentScoreInput): Promise<ContentScoreResult>;
  close?(): Promise<void>;
}

export type RiskState = 'clean' | 'otp_verification' | 'soft_block' | 'shadowban' | 'captcha';
export interface RiskAssessInput { url: string; title?: string; text?: string; httpStatus?: number; authState?: string; challengeKind?: string }
export interface RiskAssessResult { state: RiskState; confidence: number; haltWrites: boolean; signals: string[] }
export interface RiskDiscriminator {
  readonly manifest: CapabilityManifest;
  assessRisk(input: RiskAssessInput): RiskAssessResult | Promise<RiskAssessResult>;
  invoke(input: RiskAssessInput): Promise<RiskAssessResult>;
  close?(): Promise<void>;
}

export interface PolicyPlanInput { goal: string; url: string; snapshotText: string; maxSteps?: number; minConfidence?: number }
export interface PolicyPlanResult { steps: Array<Record<string, unknown>>; expect?: Record<string, unknown>; confidence: number; escalateToCloud: boolean; rationale: string }
export interface BrowserPolicyModel {
  readonly manifest: CapabilityManifest;
  planSteps(input: PolicyPlanInput): PolicyPlanResult | Promise<PolicyPlanResult>;
  invoke(input: PolicyPlanInput): Promise<PolicyPlanResult>;
  close?(): Promise<void>;
}

export interface IdlePlanner {
  readonly manifest: CapabilityManifest;
  plan(scene: IdleScene): IdleStep[] | Promise<IdleStep[]>;
  invoke(scene: IdleScene): Promise<IdleStep[]>;
  close?(): Promise<void>;
}

export interface IdleOptions {
  minPauseMs: number;
  maxPauseMs: number;
  marginPx: number;
  protectedSites?: string[];
}

export interface DownloadOptions {
  directory?: string;
  maxBytes?: number;
  timeoutMs?: number;
  scanCommand?: string[];
  scanTimeoutMs?: number;
}

export interface AuthMatcher {
  status?: number | number[];
  redirectTo?: string;
  urlIncludes?: string;
  bodyIncludes?: string;
  bodyExcludes?: string;
  bodyMatches?: string;
}

export interface AuthRecipe {
  site: string;
  aliases?: string[];
  probe: {
    url: string;
    follow?: number;
    loggedIn: AuthMatcher | AuthMatcher[];
    loggedOut: AuthMatcher | AuthMatcher[];
  };
  sessionCookies?: string[];
  account?: { meta?: string; regex?: string };
  verified?: boolean;
  note?: string;
}

export interface EstimateAssumptions {
  charsPerToken: number;
  screenshotTokens: number;
  captchaTokensPerAttempt: number;
  captchaAttemptsWithoutOcr: number;
  humanSecondsPerCaptcha: number;
  sessionGapMinutes: number;
  thinkCapSeconds: number;
  slowNavigateMs: number;
  repeatThreshold: number;
}

export const DEFAULT_ASSUMPTIONS: EstimateAssumptions = {
  charsPerToken: 4,
  screenshotTokens: 1600,
  captchaTokensPerAttempt: 1500,
  captchaAttemptsWithoutOcr: 2,
  humanSecondsPerCaptcha: 20,
  sessionGapMinutes: 30,
  thinkCapSeconds: 300,
  slowNavigateMs: 5000,
  repeatThreshold: 3
};

export const taskDefaults = {
  notifyWhenStuck: true, tidyOnFinish: true, tidyOnIdle: true, showWorking: true, lockInputWhileWorking: true, forbidCrossTask: false,
  historyDays: 30, idleEndMinutes: 15, theme: 'system' as 'system' | 'light' | 'dark'
};
export type TaskSettings = typeof taskDefaults;

export function taskSettings(input?: Record<string, unknown>, defaults = taskDefaults, strict = false): TaskSettings {
  const next = { ...defaults };
  for (const key of ['notifyWhenStuck', 'tidyOnFinish', 'tidyOnIdle', 'showWorking', 'lockInputWhileWorking', 'forbidCrossTask'] as const) {
    if (typeof input?.[key] === 'boolean') next[key] = input[key];
    else if (strict && input?.[key] !== undefined) throw new Error(`${key} must be boolean`);
  }
  if (typeof input?.closeTabsOnEnd === 'boolean') next.tidyOnFinish = input.closeTabsOnEnd;
  else if (strict && input?.closeTabsOnEnd !== undefined) throw new Error('closeTabsOnEnd must be boolean');
  if (typeof input?.idleEndMinutes === 'number' && Number.isFinite(input.idleEndMinutes) && input.idleEndMinutes >= 0 && input.idleEndMinutes <= 1440) next.idleEndMinutes = input.idleEndMinutes;
  else if (strict && input?.idleEndMinutes !== undefined) throw new Error('idleEndMinutes must be a number from 0 to 1440');
  if (typeof input?.historyDays === 'number' && Number.isInteger(input.historyDays) && input.historyDays >= 0 && input.historyDays <= 3650) next.historyDays = input.historyDays;
  else if (strict && input?.historyDays !== undefined) throw new Error('historyDays must be an integer from 0 to 3650');
  if (input?.theme === 'system' || input?.theme === 'light' || input?.theme === 'dark') next.theme = input.theme;
  else if (strict && input?.theme !== undefined) throw new Error('theme must be system, light, or dark');
  return next;
}

export type PluginSlot = 'pointer' | 'keyboard' | 'ocr' | 'pacing' | 'idle' | 'discriminator.content' | 'discriminator.risk' | 'policy.browser' | 'session.cadence';

export type PluginEntry =
  | { module: string }
  | { id: string; command: string[]; kind?: PluginSlot; version?: string; description?: string; timeoutMs?: number };

export interface PageSummary { id: number; url: string; title: string; active: boolean; profile?: string; engine?: string; openedBy?: { agent: string; session?: string; window?: string } }
export interface RefInfo { ref: string; role: string; name: string; nameInferred?: boolean; snapshotId: string; line?: string; frame?: number }
export interface SnapshotResult {
  id: string;
  pageId: number;
  url: string;
  title: string;
  text: string;
  hash: string;
  refs: Record<string, RefInfo>;
}

export type ChallengeStatus =
  | 'detected' | 'ocr_running' | 'ai_recovery_required' | 'human_required'
  | 'human_takeover' | 'resolved_unverified' | 'failed' | 'cancelled';

export interface ChallengeJob {
  id: string;
  pageId: number;
  origin: string;
  kind: 'text_image' | 'slider' | 'click_sequence' | 'interactive' | 'interstitial' | 'unknown';
  status: ChallengeStatus;
  createdAt: string;
  updatedAt: string;
  ocrAttempts: number;
  aiAttempts: number;
  checkpointActionId?: string;
  checkpointUrl: string;
  detail: string;
}

export interface ChallengeSummary {
  id: string;
  kind: ChallengeJob['kind'];
  status: ChallengeStatus;
  origin: string;
  detail: string;
  updatedAt: string;
  next: string;
}

/** Engine sharding (issue #10): how many data-plane engine processes serve the one control plane. */
export interface EngineScaleOptions {
  /** 1 (default) runs everything in this process; a number > 1 or 'auto' spreads profiles over worker shards. */
  shards?: 'auto' | number;
  maxPagesPerShard?: number;
  maxShards?: number;
  scaleUpLagMs?: number;
  scaleUpCdpP90Ms?: number;
  workerTimeoutMs?: number;
}
export const ENGINE_DEFAULTS = { shards: 1, maxPagesPerShard: 20, maxShards: 8, scaleUpLagMs: 80, scaleUpCdpP90Ms: 400, workerTimeoutMs: 45000 } as const;
export type EngineSettings = { shards: 'auto' | number; maxPagesPerShard: number; maxShards: number; scaleUpLagMs: number; scaleUpCdpP90Ms: number; workerTimeoutMs: number };
export const engineSettings = (config: Pick<AppConfig, 'engine'>): EngineSettings => ({ ...ENGINE_DEFAULTS, ...config.engine });

/** Long-run resource hygiene (issues #11, #19, #20): orphan reconciliation, concurrency gates, tab budgets and back-pressure. */
export interface HygieneOptions {
  enabled?: boolean;
  reconcileIntervalMs?: number;
  createGraceMs?: number;
  rendererSlack?: number;
  maxOrphansBeforeRecycle?: number;
  maxRenderersPerShard?: number;
  maxEventLoopLagMs?: number;
  maxCdpRttP90Ms?: number;
  maxInFlightOpens?: number;
  maxConcurrentNavigations?: number;
  maxQueuedNavigations?: number;
  navQueueTimeoutMs?: number;
  maxConcurrentLaunches?: number;
  externalBrowserIdleMs?: number;
  maxConcurrentExternalBrowsers?: number;
  launchCdpTimeoutMs?: number;
  maxTabsPerProfile?: number;
  idleAgentTabTtlMs?: number;
  busyRetryAfterMs?: number;
}
export const HYGIENE_DEFAULTS = {
  enabled: true, reconcileIntervalMs: 15000, createGraceMs: 5000, rendererSlack: 6, maxOrphansBeforeRecycle: 4, maxRenderersPerShard: 48,
  maxEventLoopLagMs: 350, maxCdpRttP90Ms: 2000, maxInFlightOpens: 0,
  maxConcurrentNavigations: 8, maxQueuedNavigations: 128, navQueueTimeoutMs: 15000,
  maxConcurrentLaunches: 3, launchCdpTimeoutMs: 35000,
  externalBrowserIdleMs: 0, maxConcurrentExternalBrowsers: 0,
  maxTabsPerProfile: 0, idleAgentTabTtlMs: 0,
  busyRetryAfterMs: 1500
} as const;
export type HygieneSettings = { [K in keyof typeof HYGIENE_DEFAULTS]: (typeof HYGIENE_DEFAULTS)[K] extends boolean ? boolean : number };
export const hygieneSettings = (config: Pick<AppConfig, 'browser'>): HygieneSettings => ({ ...HYGIENE_DEFAULTS, ...config.browser.hygiene });

/** Issue #17: commit-first navigation readiness specification and partial-load diagnostics. */
export type ReadyWhenSpec = string | {
  selector?: string;
  text?: string;
  readable?: boolean;
  timeoutMs?: number;
};

export interface SlowResource {
  url: string;
  host: string;
  resourceType: string;
  elapsedMs: number;
}

export type AuditMode = 'full' | 'compact' | 'off';
export interface AuditOptions {
  directory: string;
  captureScreenshots: boolean;
  screenshotQuality?: number;
  screenshotRetentionDays?: number;
  retentionDays?: number;
  redactUrls?: boolean;
  mode?: AuditMode;
  maxSegmentBytes?: number;
  maxSegments?: number;
  maxSnapshots?: number;
  maxScreenshots?: number;
  flushIntervalMs?: number;
}

export interface AppConfig {
  uiLanguage?: string;
  settingsFile: string;
  configProvenance?: { sources: string[]; local: string; localFound: boolean; settingsFile: string; settingsFound: boolean };
  taskDirectory?: string;
  tasks?: { closeTabsOnEnd?: boolean; idleEndMinutes?: number; forbidCrossTask?: boolean };
  taskSettings?: TaskSettings;
  mode?: 'server' | 'desktop';
  server: { host: string; port: number };
  browser: {
    executablePath: string;
    userDataDir: string;
    persistSessionCookies?: boolean;
    headless: boolean;
    settleMs: number;
    readLimit: number;
    systemPasteSettleMs: number;
    automationViewport?: { width: number; height: number };
    ambientMouse: { enabled: boolean; minPauseMs: number; maxPauseMs: number; marginPx: number; protectedSites?: string[] };
    pacing?: Partial<PacingOptions>;
    mouse: { minSteps: number; maxSteps: number; minDelayMs: number; maxDelayMs: number };
    typing?: Partial<TypingCadenceOptions>;
    memory?: { networkServiceInProcess?: boolean };
    actionTimeoutMs?: number;
    fastInputSites?: string[];
    connectionProbeAfterMs?: number;
    allowPageScripts?: boolean;
    engine?: EngineKind;
    engineRules?: EngineRule[];
    restoreWorkspace?: boolean;
    showAgentPointer?: boolean;
    identityRules?: IdentityRule[];
    cadence?: SessionCadenceOptions;
    hygiene?: HygieneOptions;
    /** Where named profiles live when it is not userDataDir (engine shards keep their own default profile). */
    profilesRoot?: string;
    /** Whether desktop boot navigates the initial tab to /home (default true; false for headless fleets). */
    openHomeOnStartup?: boolean;
    /** Issue #17: commit timeout (default 30000 ms) and post-commit DOM readiness budget before returning partial. */
    navCommitTimeoutMs?: number;
    navReadinessMs?: number;
  };
  engine?: EngineScaleOptions;
  downloads?: DownloadOptions;
  uploads?: { maxBytes?: number; allowedRoots?: string[] };
  auth?: { sites?: string[]; recipes?: AuthRecipe[] };
  capabilities: {
    pointer: string;
    keyboard?: string;
    pacing?: string;
    idle?: string;
    challengeOcr: string;
    clipboard: string;
    discriminatorContent?: string;
    discriminatorRisk?: string;
    policyBrowser?: string;
    sessionCadence?: string;
    plugins?: PluginEntry[];
  };
  ecosystem?: { pluginsDir?: string; autoDiscoverPlugins?: boolean };
  audit: AuditOptions;
  insights?: Partial<EstimateAssumptions>;
  home?: { quickLinks?: Array<{ name: string; url: string; color?: string; icon?: string }> };
  profiles?: Record<string, ProfileOptions>;
  proxy?: ProxyOptions;
  challenge: {
    pythonCommand: string;
    pythonFallback: string;
    ocrPrewarm?: 'agent' | 'startup' | 'off' | boolean;
    ocrIdleUnloadMinutes?: number;
    timeoutMs: number;
    maxImageBytes: number;
    maxOcrAttempts: number;
    maxAiAttempts: number;
    autoSubmit: boolean;
    sampleMs?: number;
    frameIntervalMs?: number;
  };
}
