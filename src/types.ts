import type { PluginEntry } from './capabilities/plugins.js';

export interface AppConfig {
  uiLanguage?: string;
  settingsFile: string;
  /** Set by loadConfig (internal, for diagnostics): sources as supplied (relative stays relative); local and settingsFile resolved to absolute paths, with whether they were found. */
  configProvenance?: { sources: string[]; local: string; localFound: boolean; settingsFile: string; settingsFound: boolean };
  taskDirectory?: string;
  tasks?: { closeTabsOnEnd?: boolean; idleEndMinutes?: number; forbidCrossTask?: boolean };
  taskSettings?: import('./tasks/settings.js').TaskSettings;
  mode?: 'server' | 'desktop';
  server: { host: string; port: number };
  browser: {
    executablePath: string;
    userDataDir: string;
    /** Keep session cookies across restarts like a normal browser (default true). */
    persistSessionCookies?: boolean;
    headless: boolean;
    settleMs: number;
    readLimit: number;
    systemPasteSettleMs: number;
    automationViewport?: { width: number; height: number };
    /** Idle behaviour while the agent thinks; what it does is the `idle` slot. `protectedSites` are never left. */
    ambientMouse: { enabled: boolean; minPauseMs: number; maxPauseMs: number; marginPx: number; protectedSites?: string[] };
    /** Overrides for the human pacing model (see DEFAULT_PACING). */
    pacing?: Partial<import('./browser/Pacing.js').PacingOptions>;
    mouse: { minSteps: number; maxSteps: number; minDelayMs: number; maxDelayMs: number };
    /** Overrides for the human keyboard's timing model (see DEFAULT_TYPING). */
    typing?: Partial<import('./browser/HumanKeyboard.js').TypingOptions>;
    /** Memory housekeeping that never costs speed; see docs/memory.md. */
    memory?: { networkServiceInProcess?: boolean };
    /** Per-step timeout for locating and acting on an element (default 5000 ms). */
    actionTimeoutMs?: number;
    /**
     * Sites (URL substring or /regex/) where type and fill use the fast keyboard instead of human timing, for sites
     * without bot checks. Empty by default: everywhere else input stays human-paced.
     */
    fastInputSites?: string[];
    /** With the Electron app: after this long without calls (sleep?), check the DevTools connection answers first (default 60000). */
    connectionProbeAfterMs?: number;
    /** Let agents run JavaScript in pages (the evaluate tool). Off by default; see docs/page-scripts.md. */
    allowPageScripts?: boolean;
  };
  /** Files Waymark fetches on request (the download tool); see docs/downloads.md. */
  downloads?: import('./browser/Downloads.js').DownloadOptions;
  uploads?: { maxBytes?: number; allowedRoots?: string[] };
  /**
   * Sign-in checks (auth_status; docs/auth-status.md). sites: checked when a call names none, besides the recipe sites
   * that have cookies. recipes: how to probe a site; one for a built-in site replaces it.
   */
  auth?: { sites?: string[]; recipes?: import('./browser/authRecipes.js').AuthRecipe[] };
  capabilities: { pointer: string; keyboard?: string; pacing?: string; idle?: string; challengeOcr: string; clipboard: string; plugins?: PluginEntry[] };
  audit: {
    directory: string;
    /** Save a small JPEG of the page after every navigation and action (local only). */
    captureScreenshots: boolean;
    screenshotQuality?: number;
    /** Screenshots older than this many days are deleted at startup (0 keeps them). */
    screenshotRetentionDays?: number;
    /** Ledger entries older than this many days are removed at startup (0 keeps everything, the default). */
    retentionDays?: number;
    /** Mask credential-like URL query parameters (token, password, sig, ...) in the ledger. Default true. */
    redactUrls?: boolean;
  };
  /** Assumptions behind the dashboard's estimates; every estimate is labelled as such. */
  insights?: Partial<import('./insights/Insights.js').EstimateAssumptions>;
  /** Start-page shortcuts; override per machine in the local settings file. */
  home?: { quickLinks?: Array<{ name: string; url: string; color?: string; icon?: string }> };
  /** Named profiles besides `default`, each with storage of its own (docs/profiles.md). */
  profiles?: Record<string, import('./profiles.js').ProfileOptions>;
  /** Which addresses go through which proxy (docs/proxy.md); left out, the system proxy as before. */
  proxy?: import('./profiles.js').ProxyOptions;
  challenge: {
    pythonCommand: string;
    pythonFallback: string;
    /**
     * When the OCR model is loaded ahead of need: 'agent' (default) as soon as any agent talks to Waymark (MCP
     * connect, any tool call, any CLI command); 'startup' also right after launch; 'off' only when a CAPTCHA appears.
     */
    ocrPrewarm?: 'agent' | 'startup' | 'off' | boolean;
    /** Unload the OCR worker after this many minutes without agent activity (default 20, 0 = never). */
    ocrIdleUnloadMinutes?: number;
    timeoutMs: number;
    maxImageBytes: number;
    maxOcrAttempts: number;
    maxAiAttempts: number;
    autoSubmit: boolean;
    /** How long an animated challenge (a prompt that plays its items, blinking text) is sampled; default 4000 ms. */
    sampleMs?: number;
    /** Time between sampled frames; default 100 ms. */
    frameIntervalMs?: number;
  };
}

/** profile: the tab's profile when it is not default (docs/profiles.md). */
export interface PageSummary { id: number; url: string; title: string; active: boolean; profile?: string; openedBy?: { agent: string; session?: string; window?: string } }
/**
 * nameInferred: the element has no accessible name; `name` is a hint Waymark found (icon class, tooltip, link address, image file), shown in parentheses.
 * frame: the element is inside that frame of the page (the snapshot's "Frame N: address" line).
 */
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

/** A challenge job as an agent sees it with a read or snapshot of its page: what it is and what to do next. */
export interface ChallengeSummary {
  id: string;
  kind: ChallengeJob['kind'];
  status: ChallengeStatus;
  origin: string;
  detail: string;
  updatedAt: string;
  next: string;
}
