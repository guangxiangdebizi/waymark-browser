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
  /** How long a call waits for a free external browser at that limit when it has no deadline of its own; 0 answers ENGINE_BUSY at once (#223). */
  externalBrowserWaitMs?: number;
  launchCdpTimeoutMs?: number;
  /** An external browser that answers nothing for this long is ended, and starts again with the next tab; 0 never ends one (#224). */
  browserSilentMs?: number;
  maxTabsPerProfile?: number;
  idleAgentTabTtlMs?: number;
  busyRetryAfterMs?: number;
  /** Memory all browsers together may use, in MB; 0 watches only the computer's (or container's) own memory (#100). */
  maxBrowserMemoryMb?: number;
  /** Share of memory in use from which idle agent tabs are parked, and from which idle profiles are. */
  memorySoftRatio?: number;
  memoryHardRatio?: number;
  /** How long a tab or profile must have been unused before memory pressure may park it; 0 never parks. */
  idleProfileParkMs?: number;
  /** Profiles whose browser is never parked for memory. */
  pinnedProfiles?: readonly string[];
  /** Room for one kind of cache (pages, compiled scripts) in one profile, in bytes; 0 leaves it to the browser (#89). */
  diskCacheBytes?: number;
  /** Empty the caches of a profile whenever it is parked. Its next use loads everything from the network again. */
  trimCacheOnPark?: boolean;
}
export const HYGIENE_DEFAULTS = {
  enabled: true, reconcileIntervalMs: 15000, createGraceMs: 5000, rendererSlack: 6, maxOrphansBeforeRecycle: 4, maxRenderersPerShard: 48,
  maxEventLoopLagMs: 350, maxCdpRttP90Ms: 2000, maxInFlightOpens: 0,
  maxConcurrentNavigations: 8, maxQueuedNavigations: 128, navQueueTimeoutMs: 15000,
  maxConcurrentLaunches: 3, launchCdpTimeoutMs: 35000,
  externalBrowserIdleMs: 0, maxConcurrentExternalBrowsers: 0,
  // MCP clients give up after 60 s by default. This leaves a browser 15 s to start, and the answer still arrives.
  externalBrowserWaitMs: 45_000,
  // With the browser's new start this still fits into those 60 s. A computer that is short of time gets three times as long.
  browserSilentMs: 20_000,
  maxTabsPerProfile: 0, idleAgentTabTtlMs: 0,
  busyRetryAfterMs: 1500,
  maxBrowserMemoryMb: 0, memorySoftRatio: 0.85, memoryHardRatio: 0.93, idleProfileParkMs: 300_000,
  diskCacheBytes: 104_857_600, trimCacheOnPark: false
} as const;
export type HygieneSettings = { [K in keyof typeof HYGIENE_DEFAULTS]: (typeof HYGIENE_DEFAULTS)[K] extends boolean ? boolean : number };
export const hygieneSettings = (config: { browser: { hygiene?: HygieneOptions } }): HygieneSettings => ({ ...HYGIENE_DEFAULTS, ...config.browser.hygiene });
