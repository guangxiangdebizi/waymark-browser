import type { DeviceOptions } from './deviceOptions.js';
import { type PacingOptions } from './pacingOptions.js';
import type { Page } from 'playwright-core';
import type { IdleGating } from './idleSettings.js';
import type { NetworkOptions } from './networkSettings.js';
import type { IdentityRule, SessionCadenceOptions } from './readTypes.js';
import type { SafetyOptions } from './safetyTypes.js';
import type { InstanceEnvironment } from './instanceEnvironment.js';
import type { ProfileHabits } from './profileHabits.js';
import type { HygieneOptions } from './hygieneOptions.js';
import type { KernelSource } from './engineProvider.js'; import type { IsolationOptions } from './isolationOptions.js';
export type { IdentityRule, SessionCadenceOptions, SafetyOptions };

export type CapabilityKind =
  | 'perception'
  | 'action'
  | 'challenge'
  | 'security'
  | 'recovery'
  | 'audit'
  | 'discriminator'
  | 'policy' | 'notification' | 'storage';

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
export type EngineKind = 'auto' | 'electron' | 'chrome' | 'edge' | 'chromium' | 'camoufox' | 'firefox';
export type ConcreteEngine = Exclude<EngineKind, 'auto'>;
export const ENGINE_KINDS: readonly EngineKind[] = ['auto', 'electron', 'chrome', 'edge', 'chromium', 'camoufox', 'firefox'];
export interface EngineRule { match: string | string[]; engine: ConcreteEngine }

/** Issue #15: whether a profile presents its Persona; `auto` decides once per profile and keeps the decision. */
export const PERSONA_SETTINGS = ['auto', 'on', 'off'] as const;
export type PersonaSetting = typeof PERSONA_SETTINGS[number];
/** Issue #15: where a profile's Persona takes its time zone and languages from; or an ISO country code (geoRegions.ts). */
export const GEO_KEYWORDS = ['auto', 'host', 'domestic', 'international'] as const;
export type GeoSetting = typeof GEO_KEYWORDS[number] | (string & {});

export interface CookieReuseOptions {
  autoReuse?: 'off' | 'allowlist' | 'auto';
  autoReuseDomains?: string[];
  autoReuseBrowsers?: string[];
  anonymous?: boolean;
}

/** A Persona of another operating system than this machine's; refused unless allowed (#97). */
export interface CrossOsOptions { personaOs?: 'windows' | 'macos' | 'linux'; allowCrossOs?: boolean }

export const BROWSER_MODES = ['compat', 'kernel'] as const;
export type BrowserMode = typeof BROWSER_MODES[number];
export type NewProfileMode = BrowserMode | 'original';

export interface ProfileOptions extends CrossOsOptions {
  label?: string;
  color?: string;
  userDataDir?: string;
  proxy?: string;
  /** Hosts that go around this profile's proxy and see this computer's own address (core/hostPatterns.ts). */
  directHosts?: string[];
  engine?: EngineKind;
  /** No value preserves the pre-mode launch policy, including its engine preference. */
  browserMode?: BrowserMode;
  cookies?: CookieReuseOptions;
  /** Let Waymark move this profile to another pool node when its egress circuit opens; anonymous profiles only (#9). */
  rotateEgressOnDegraded?: boolean;
  /** Per-profile typing speed tier or custom typing cadence parameters (#14). */
  typing?: TypingSpeedTier | Partial<TypingCadenceOptions>;
  /** Present the profile's Persona: auto (decided once), on, off (#15). Falls back to browser.persona. */
  persona?: PersonaSetting;
  /** Persona time zone and languages: auto, host, domestic, international or a country code (#15). Falls back to browser.geo. */
  geo?: GeoSetting;
  /** navigator.languages and Accept-Language, first one also the locale; the time zone still follows `geo` (#79). */
  languages?: string[];
  /** Service Worker blocking and allow-listed launch switches for isolated runs; off by default (#155). */ isolation?: IsolationOptions;
  /** The device its Persona presents and when it changes (#144). */
  device?: DeviceOptions;
  extensions?: string[]; // managed-store ids, loaded in this profile's own browser only (#120)
}

export interface ProxyRule { match: string | string[]; server: string }
export interface ProxyOptions {
  default?: string;
  rules?: ProxyRule[];
  /** Hosts that go around the proxy in every profile, whatever its own proxy says. */
  directHosts?: string[];
}

export interface PacingContext {
  kind: string;
  sinceObservedMs: number;
  shownLines: number;
  commit: boolean;
  /** `field`: its place in the fill. `batch-step` and `requested-wait`: the step's place in its batch. */
  index?: number;
  /** Batch pauses only: which batch of this session it is, counted from 1. With `kind` and `index` it names the pause. */
  block?: number;
}

/** Where a pacing model gets its chance from: `at` gives numbers in [0, 1) for one named draw. */
export interface RandomSource { at(position: string): () => number }

export interface PacingModel {
  readonly manifest: CapabilityManifest;
  delay(context: PacingContext): number | Promise<number>;
  invoke(context: PacingContext): Promise<number>;
  close?(): Promise<void>;
}

export * from './pacingOptions.js';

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
  /** Share of key pairs in which the next key goes down before the last one is up, 0 to 1 (#180). */
  overlap?: number;
  punctuationPauseMultiplier?: number;
  newlinePauseMultiplier?: number;
  chunkSize?: [number, number];
  chunkPauseMs?: [number, number];
  tailChars?: [number, number];
  allowRichTextTypos?: boolean;
  siteRules?: TypingSiteRule[];
}

export type TypingStep =
  /** `gapMs` runs from this key's release to the next key's press. Below 0 the next key goes down that long before this one is up. */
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
  /** How the profile's person types (#180); below every number set by hand. */
  habits?: ProfileHabits;
  profile?: string;
  url?: string;
  isContentEditable?: boolean;
  ensureFocus?: () => Promise<void>;
  newlineKey?: () => Promise<'Enter' | 'Shift+Enter'>;
  signal?: AbortSignal;
  /** The text is a saved password: it goes to no plugin, and no slip of the finger is acted out. */
  secret?: true;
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

/** The mouse buttons a click can use. The primary one is the default and never has to be named. */
export const POINTER_BUTTONS = ['left', 'right'] as const;
export type PointerButton = typeof POINTER_BUTTONS[number];

export interface PointerInput {
  page: Page; x: number; y: number; signal?: AbortSignal;
  /** Set only for a secondary click, and only for a provider that lists it in `buttons`. */
  button?: PointerButton;
  /** Go straight to the point and click without a trajectory (typing speed "instant"). */
  instant?: boolean;
  /** Size of what is pointed at, in CSS pixels: a small target takes longer to reach than a large one. */
  target?: { width: number; height: number };
  /** Where the target is by now. Asked when the pointer has come and before it presses, as a page can move on the way; throws when nothing is to be pressed any more. */
  follow?: () => Promise<Pick<PointerInput, 'x' | 'y' | 'target' | 'follow'>>;
}

export interface PointerActor {
  readonly manifest: CapabilityManifest;
  /** The buttons `invoke` can press. Left out: only the primary one, so a secondary click is refused before it starts. */
  readonly buttons?: readonly PointerButton[];
  /** Moves to the point and presses there. */
  invoke(input: PointerInput): Promise<void>;
  move(input: PointerInput, purpose?: 'click' | 'hover' | 'ambient'): Promise<void>;
  /** Presses at the point the pointer has just come to. Left out: a target that moves while the pointer is on its way is not followed. */
  press?(input: PointerInput): Promise<void>;
  position?(page: Page): { x: number; y: number } | undefined;
  place?(page: Page, point: { x: number; y: number }): void;
  close?(): Promise<void>;
}

export interface TrajectoryPoint { x: number; y: number; dt?: number }

export interface TrajectoryRequest {
  from: { x: number; y: number };
  to: { x: number; y: number };
  viewport?: { width: number; height: number };
  target?: { width: number; height: number };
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


/** `minLength`: how short the text may be, for a caller that knows; left out, a text for readers has some length. */
export interface ContentScoreInput { url?: string; text: string; title?: string; topic?: string; action?: string; minLength?: number }
export interface ContentScoreResult { quality: number; humanLikeness: number; relevance: number; allowAction: boolean; reasons: string[] }
export interface ContentDiscriminator {
  readonly manifest: CapabilityManifest;
  scoreContent(input: ContentScoreInput): ContentScoreResult | Promise<ContentScoreResult>;
  invoke(input: ContentScoreInput): Promise<ContentScoreResult>;
  close?(): Promise<void>;
}

export type RiskState = 'clean' | 'otp_verification' | 'soft_block' | 'shadowban' | 'captcha';
export interface RiskAssessInput { url: string; title?: string; text?: string; httpStatus?: number; authState?: string; challengeKind?: string; action?: { kind: string; targetRole?: string; targetName?: string; valueLength?: number } }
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

export interface IdleOptions extends IdleGating {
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
  notifyWhenStuck: true, tidyOnFinish: true, tidyOnIdle: false, showWorking: true, lockInputWhileWorking: true, forbidCrossTask: false,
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

export type PluginSlot = 'scroll' | 'pointer' | 'keyboard' | 'ocr' | 'pacing' | 'idle' | 'discriminator.content' | 'discriminator.risk' | 'policy.browser' | 'session.cadence' | 'notifier';

export type PluginEntry =
  | { module: string }
  | { id: string; command: string[]; kind?: PluginSlot; version?: string; description?: string; timeoutMs?: number };

export interface PageSummary { id: number; url: string; title: string; active: boolean; profile?: string; engine?: string; notRestored?: string; openedBy?: { agent: string; session?: string; window?: string } }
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

export * from './hygieneOptions.js';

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
  /** Room all pictures of the ledger may take; the oldest go first. 0: no limit. */
  maxScreenshotBytes?: number;
  flushIntervalMs?: number;
}

/** A key of a configuration or settings file that has no effect there (#138). It names keys and files, never values. */
export interface SettingProblem { file: string; path: string; message: string; suggestions?: string[] }

export interface AppConfig {
  /** Settings of this instance that are environment variables, without their WAYMARK_ (instanceEnvironment.ts). */
  environment?: InstanceEnvironment;
  uiLanguage?: string;
  uiTimezone?: string;
  settingsFile: string;
  network?: NetworkOptions;
  configProvenance?: { sources: string[]; local: string; localFound: boolean; settingsFile: string; settingsFound: boolean; problems?: SettingProblem[] };
  taskDirectory?: string;
  tasks?: { closeTabsOnEnd?: boolean; tidyOnIdle?: boolean; idleEndMinutes?: number; forbidCrossTask?: boolean };
  taskSettings?: TaskSettings; notifications?: import('./notifications.js').NotificationOptions;
  mode?: 'server' | 'desktop'; access?: import('./auth/policy.js').AccessOptions;
  server: { host: string; port: number };
  browser: CrossOsOptions & {
    executablePath: string;
    userDataDir: string;
    persistSessionCookies?: boolean;
    headless: boolean;
    settleMs: number;
    /** How long after a page came a read waits for its first text, while it shows none; 0 reads at once. Default 5000 (#379). */
    firstTextMs?: number;
    readLimit: number;
    /** How long a paste may take to show in the page before the text is typed in instead (both clipboard providers). */
    systemPasteSettleMs: number;
    automationViewport?: { width: number; height: number };
    ambientMouse: IdleOptions & { enabled: boolean };
    pacing?: Partial<PacingOptions>;
    mouse: { minSteps: number; maxSteps: number; minDelayMs: number; maxDelayMs: number };
    typing?: Partial<TypingCadenceOptions>;
    memory?: { networkServiceInProcess?: boolean };
    actionTimeoutMs?: number;
    fastInputSites?: string[];
    connectionProbeAfterMs?: number;
    allowPageScripts?: boolean;
    engine?: EngineKind;
    /** A creation-time preference, never a live override of existing profiles. */
    newProfileMode?: NewProfileMode;
    /** A local pin only for explicit kernel mode. It must not redirect legacy Chromium profiles. */
    modeKernel?: KernelSource;
    engineRules?: EngineRule[];
    /** A user-supplied patched Chromium kernel pinned by SHA-256 (#99); every profile's isolation unless it sets its own (#155). */ kernel?: KernelSource; isolation?: IsolationOptions;
    restoreWorkspace?: boolean;
    showAgentPointer?: boolean;
    identityRules?: IdentityRule[];
    /** The owner's word on how careful input is on an origin (#101). */
    inputRules?: import('./inputPolicyTypes.js').InputRule[];
    cadence?: SessionCadenceOptions;
    hygiene?: HygieneOptions;
    /** Where named profiles live when it is not userDataDir (engine shards keep their own default profile). */
    profilesRoot?: string;
    /** The default profile's persona and geo settings, and the fallback of declared profiles (#15; docs/profiles.md). */
    persona?: PersonaSetting;
    geo?: GeoSetting;
    languages?: string[];
    /** Issue #20: whether desktop boot navigates the initial tab to /home (default true; false for headless fleets). */
    openHomeOnStartup?: boolean;
    /** Issue #17: commit timeout (default 30000 ms) and post-commit DOM readiness budget before returning partial. */
    navCommitTimeoutMs?: number;
    gpuWatchMs?: number;
    navReadinessMs?: number;
  };
  engine?: EngineScaleOptions;
  safety?: SafetyOptions;
  downloads?: DownloadOptions;
  uploads?: { maxBytes?: number; allowedRoots?: string[] };
  extensions?: { agentInstall?: boolean }; // whether agents may install, remove and assign extensions (#120)
  auth?: { sites?: string[]; recipes?: AuthRecipe[] };
  capabilities: {
    pointer: string;
    scroll?: string;
    keyboard?: string;
    pacing?: string;
    idle?: string;
    challengeOcr: string;
    clipboard: string;
    discriminatorContent?: string;
    discriminatorRisk?: string;
    policyBrowser?: string;
    policySafety?: string;
    sessionCadence?: string; notifier?: string; policyInput?: string; syncStorage?: string;
    plugins?: PluginEntry[];
  };
  /** trustedModules: SHA-256 hashes of workflow code this user allowed to run (docs/plugins.md). */
  ecosystem?: { pluginsDir?: string; autoDiscoverPlugins?: boolean; trustedModules?: string[]; /** Workflow modules of schedules that run side by side; 3 when left out (#218). */ modulesAtOnce?: number; /** Local folders the plaza offers packages from (#125). */ plazaFolders?: string[] };
  audit: AuditOptions; netlog?: import('./netlogOptions.js').NetlogOptions; schedules?: import('./scheduleOptions.js').ScheduleOptions; collecting?: import('./collectOptions.js').CollectOptions; assistant?: import('./keepOptions.js').AssistantOptions; updates?: import('./updateOptions.js').UpdateOptions;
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
