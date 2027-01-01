import type { DeviceOptions } from './deviceOptions.js';
import { INSTANCE_ENVIRONMENT } from './instanceEnvironment.js';
import type { KernelSource } from './engineProvider.js';
import type { IsolationOptions } from './isolationOptions.js';
import type { AccessOptions } from './auth/policy.js';
import type { NetworkOptions, PublicList, NodeResolverOptions, CoreOptions, EgressHealthOptions } from './networkSettings.js';
import type { NotificationChannel, NotificationOptions } from './notifications.js';
import type { AppConfig, AuditOptions, AuthMatcher, AuthRecipe, CookieReuseOptions, DownloadOptions, EngineRule, EngineScaleOptions, EstimateAssumptions, HygieneOptions, PacingOptions, ProfileOptions, ProxyOptions, ProxyRule, TaskSettings, TypingCadenceOptions, TypingSiteRule } from './options.js';
import type { NetlogOptions } from './netlogOptions.js';
import { MODULES_AT_ONCE, modulesAtOnceProblem } from './modulesAtOnce.js';
import { COLLECT_SETTINGS, type CollectOptions } from './collectOptions.js';
import { ASSISTANT_SETTINGS, AUDIT_SETTINGS, type AssistantOptions } from './keepOptions.js';
import { UPDATE_SETTINGS, type UpdateOptions } from './updateOptions.js';
import { SCHEDULE_SETTINGS, type ScheduleOptions } from './scheduleOptions.js';
import type { InputRule } from './inputPolicyTypes.js';
import type { IdentityRule, SessionCadenceOptions } from './readTypes.js';
import type { SafetyOptions } from './safetyTypes.js';

/**
 * Every setting a configuration or settings file may hold (#138). The compiler keeps the list complete: `group<T>` must
 * name each key of `T`, so a setting added to the types does not build until it is here, and one removed no longer fits.
 *
 * `'value'` is a setting; `fields` a group of them; `list` a list whose entries are groups (one entry may stand alone);
 * `map` names of the owner's choice over one kind of group; `'open'` belongs to a plugin, which names its own keys.
 */
export type SettingSpec = 'value' | 'open' | { fields: Readonly<Record<string, SettingSpec>> } | { list: SettingSpec } | { map: SettingSpec };
type Fields<T> = { [K in keyof Required<T>]: SettingSpec };
const group = <T>(fields: Fields<T>): SettingSpec => ({ fields: fields as Record<string, SettingSpec> });

const V = 'value' as const;
const typingFields: Fields<Omit<TypingCadenceOptions, 'siteRules'>> = {
  dwellMedianMs: V, dwellSpread: V, gapMedianMs: V, gapSpread: V, wordPauseMs: V, thinkPauseChance: V, thinkPauseMs: V, typoChance: V, tier: V,
  burstLength: V, burstFactor: V, overlap: V, punctuationPauseMultiplier: V, newlinePauseMultiplier: V, chunkSize: V, chunkPauseMs: V, tailChars: V, allowRichTextTypos: V
};
const typing = group<TypingCadenceOptions>({ ...typingFields, siteRules: { list: group<TypingSiteRule>({ site: V, speed: V, typing: { fields: typingFields } }) } });
const task: Fields<TaskSettings & { closeTabsOnEnd: boolean }> = {
  notifyWhenStuck: V, tidyOnFinish: V, tidyOnIdle: V, showWorking: V, lockInputWhileWorking: V, forbidCrossTask: V, historyDays: V, idleEndMinutes: V, theme: V, closeTabsOnEnd: V
};
const matcher: SettingSpec = { list: group<AuthMatcher>({ status: V, redirectTo: V, urlIncludes: V, bodyIncludes: V, bodyExcludes: V, bodyMatches: V }) };
const engineRules: SettingSpec = { list: group<EngineRule>({ match: V, engine: V }) };
const isolation = group<IsolationOptions>({ serviceWorkers: V, extraArgs: V });

const browser = group<AppConfig['browser']>({
  executablePath: V, userDataDir: V, persistSessionCookies: V, headless: V, settleMs: V, firstTextMs: V, readLimit: V, systemPasteSettleMs: V,
  automationViewport: group<NonNullable<AppConfig['browser']['automationViewport']>>({ width: V, height: V }),
  ambientMouse: group<AppConfig['browser']['ambientMouse']>({ enabled: V, minPauseMs: V, maxPauseMs: V, marginPx: V, protectedSites: V, ownerProtectedSites: V, agentInactiveMinutes: V }),
  pacing: group<PacingOptions>({ reactionMs: V, reactionSpread: V, readPerLineMs: V, readCapMs: V, commitMs: V, fieldGapMs: V, batchGapMs: V, seed: V }),
  mouse: group<AppConfig['browser']['mouse']>({ minSteps: V, maxSteps: V, minDelayMs: V, maxDelayMs: V }),
  typing, memory: group<NonNullable<AppConfig['browser']['memory']>>({ networkServiceInProcess: V }),
  actionTimeoutMs: V, fastInputSites: V, connectionProbeAfterMs: V, allowPageScripts: V, engine: V, engineRules, newProfileMode: V,
  kernel: group<KernelSource>({ path: V, url: V, sha256: V }), modeKernel: group<KernelSource>({ path: V, url: V, sha256: V }),
  isolation, restoreWorkspace: V, showAgentPointer: V,
  identityRules: { list: group<IdentityRule>({ id: V, hostPattern: V, queryParams: V, pathPattern: V, pathGroup: V, ignoreParams: V, caseInsensitive: V }) },
  inputRules: { list: group<InputRule>({ origin: V, tier: V }) },
  cadence: group<SessionCadenceOptions>({
    tempo: V, pagesPerHourBudget: V, dwellBaseMs: V, dwellPer100CharsMs: V, dwellMinMs: V, dwellMaxMs: V, pickMs: V, restEveryPages: V, restMs: V, awayEveryPages: V,
    awayMs: V, challengePenalty: V, minSpeedFactor: V, recoveryStep: V, windowSize: V, enforce: V
  }),
  hygiene: group<HygieneOptions>({
    enabled: V, reconcileIntervalMs: V, createGraceMs: V, rendererSlack: V, maxOrphansBeforeRecycle: V, maxRenderersPerShard: V, maxEventLoopLagMs: V, maxCdpRttP90Ms: V,
    maxInFlightOpens: V, maxConcurrentNavigations: V, maxQueuedNavigations: V, navQueueTimeoutMs: V, maxConcurrentLaunches: V, externalBrowserIdleMs: V,
    maxConcurrentExternalBrowsers: V, externalBrowserWaitMs: V, launchCdpTimeoutMs: V, browserSilentMs: V, maxTabsPerProfile: V, idleAgentTabTtlMs: V, busyRetryAfterMs: V,
    maxBrowserMemoryMb: V, memorySoftRatio: V, memoryHardRatio: V, idleProfileParkMs: V, pinnedProfiles: V, diskCacheBytes: V, trimCacheOnPark: V
  }),
  profilesRoot: V, persona: V, geo: V, languages: V, personaOs: V, allowCrossOs: V, openHomeOnStartup: V, navCommitTimeoutMs: V, navReadinessMs: V, gpuWatchMs: V
});

const network = group<NetworkOptions>({
  subscriptions: V, publicLists: { list: group<PublicList>({ url: V, latest: V }) }, nodes: V, refreshMinutes: V, failover: V, nodeRegions: V, checkEgress: V, checkDns: V, placeDays: V,
  egressHealth: group<EgressHealthOptions>({
    enabled: V, windowSize: V, minSamples: V, consecutiveFailuresToTrip: V, failureRateThreshold: V, cooldownMs: V, probeIntervalMs: V, probeUrl: V, probeTimeoutMs: V
  }),
  core: group<CoreOptions>({ binary: group<NonNullable<CoreOptions['binary']>>({ path: V, sha256: V }), archive: V, sources: V, github: V, timeoutSeconds: V }),
  resolvers: { list: group<NodeResolverOptions>({ subscription: V, suffixes: V, servers: V, bootstrap: V }) },
  blockLoopback: V, allowLoopbackPorts: V, maxProfilesPerExit: V, maxBridgeConnections: V, ingressHeaderBytes: V, ingressHandshakeMs: V, testConcurrency: V,
  underlay: V, profileUnderlays: V, sharingPurpose: V, rules: V, hops: V, trafficDays: V
});

const profile = group<ProfileOptions>({
  label: V, color: V, userDataDir: V, proxy: V, directHosts: V, engine: V, browserMode: V, cookies: group<CookieReuseOptions>({ autoReuse: V, autoReuseDomains: V, autoReuseBrowsers: V, anonymous: V }),
  rotateEgressOnDegraded: V, typing, persona: V, geo: V, languages: V, personaOs: V, allowCrossOs: V, isolation, extensions: V,
  device: group<DeviceOptions>({ form: V, model: V, orientation: V, input: V, keyboard: V, gpu: V, screen: V, cores: V, memory: V, change: V, seed: V, keepSiteData: V, unchecked: V, apply: V })
});

export const SETTINGS_SCHEMA = {
  // `mode` and `configProvenance` are set by the loader. Task settings may stand at the top level, where the console writes them.
  fields: {
    ...task,
    ...({
      environment: { fields: Object.fromEntries(INSTANCE_ENVIRONMENT.map(name => [name, V])) },
      uiLanguage: V, uiTimezone: V, settingsFile: V, network, taskDirectory: V, tasks: { fields: task }, taskSettings: { fields: task },
      server: group<AppConfig['server']>({ host: V, port: V }), access: group<AccessOptions>({ mode: V }), browser,
      engine: group<EngineScaleOptions>({ shards: V, maxPagesPerShard: V, maxShards: V, scaleUpLagMs: V, scaleUpCdpP90Ms: V, workerTimeoutMs: V }),
      safety: group<SafetyOptions>({ mode: V, confirmTimeoutMs: V, allowlistOrigins: V, loopWarnAt: V, loopHaltAt: V, loopWindow: V, maxOscillations: V }),
      downloads: group<DownloadOptions>({ directory: V, maxBytes: V, timeoutMs: V, scanCommand: V, scanTimeoutMs: V }),
      uploads: group<NonNullable<AppConfig['uploads']>>({ maxBytes: V, allowedRoots: V }),
      extensions: group<NonNullable<AppConfig['extensions']>>({ agentInstall: V }),
      auth: group<NonNullable<AppConfig['auth']>>({
        sites: V,
        recipes: { list: group<AuthRecipe>({
          site: V, aliases: V, probe: group<AuthRecipe['probe']>({ url: V, follow: V, loggedIn: matcher, loggedOut: matcher }), sessionCookies: V,
          account: group<NonNullable<AuthRecipe['account']>>({ meta: V, regex: V }), verified: V, note: V
        }) }
      }),
      capabilities: group<AppConfig['capabilities']>({
        pointer: V, scroll: V, keyboard: V, pacing: V, idle: V, challengeOcr: V, clipboard: V, discriminatorContent: V, discriminatorRisk: V, policyBrowser: V, policySafety: V,
        sessionCadence: V, notifier: V, policyInput: V, syncStorage: V, plugins: { list: 'open' }
      }),
      ecosystem: group<NonNullable<AppConfig['ecosystem']>>({ pluginsDir: V, autoDiscoverPlugins: V, trustedModules: V, modulesAtOnce: V, plazaFolders: V }),
      audit: group<AuditOptions>({
        directory: V, captureScreenshots: V, screenshotQuality: V, screenshotRetentionDays: V, retentionDays: V, redactUrls: V, mode: V, maxSegmentBytes: V, maxSegments: V,
        maxSnapshots: V, maxScreenshots: V, maxScreenshotBytes: V, flushIntervalMs: V
      }),
      schedules: group<ScheduleOptions>({ pagesAtOnce: V, resultRetentionDays: V, runDays: V, finishedDays: V, healthHistoryRuns: V }), assistant: group<AssistantOptions>({ keepDays: V }), updates: group<UpdateOptions>({ check: V, feed: V }), collecting: group<CollectOptions>({ atOnce: V, tries: V, keepRawDays: V }),
      netlog: group<NetlogOptions>({ enabled: V, retentionDays: V, maxMb: V, maxBodyKb: V, keepSignedIn: V }),
      insights: group<EstimateAssumptions>({
        charsPerToken: V, screenshotTokens: V, captchaTokensPerAttempt: V, captchaAttemptsWithoutOcr: V, humanSecondsPerCaptcha: V, sessionGapMinutes: V, thinkCapSeconds: V,
        slowNavigateMs: V, repeatThreshold: V
      }),
      home: group<NonNullable<AppConfig['home']>>({ quickLinks: { list: group<NonNullable<NonNullable<AppConfig['home']>['quickLinks']>[number]>({ name: V, url: V, color: V, icon: V }) } }),
      profiles: { map: profile },
      proxy: group<ProxyOptions>({ default: V, directHosts: V, rules: { list: group<ProxyRule>({ match: V, server: V }) } }),
      notifications: group<NotificationOptions>({ channels: { list: group<NotificationChannel>({ name: V, url: V, type: V, secret: V, allowPrivateHosts: V }) }, events: V }),
      challenge: group<AppConfig['challenge']>({
        pythonCommand: V, pythonFallback: V, ocrPrewarm: V, ocrIdleUnloadMinutes: V, timeoutMs: V, maxImageBytes: V, maxOcrAttempts: V, maxAiAttempts: V, autoSubmit: V,
        sampleMs: V, frameIntervalMs: V
      })
    } satisfies Fields<Omit<AppConfig, 'mode' | 'configProvenance'>>)
  } as Readonly<Record<string, SettingSpec>>
};

/** Settings whose value is looked at when a file is read: what is wrong with it, and what holds instead. */
export const SETTING_VALUES: Readonly<Record<string, (value: unknown) => string | undefined>> = {
  'ecosystem.modulesAtOnce': value => { const problem = modulesAtOnceProblem(value); return problem && `${problem}. ${MODULES_AT_ONCE} applies.`; },
  ...Object.fromEntries([SCHEDULE_SETTINGS, COLLECT_SETTINGS, AUDIT_SETTINGS, ASSISTANT_SETTINGS, UPDATE_SETTINGS].flatMap(({ name, keys, defaults, problem }) => keys.map((key): [string, (value: unknown) => string | undefined] =>
    [`${name}.${key}`, value => { const wrong = problem(key, value); return wrong && `${wrong}. ${(defaults as Record<string, unknown>)[key]} applies.`; }])))
};

/** The settings `settingsFile` may hold: config.ts applies these from it and nothing else. */
export const RUNTIME_SETTINGS: readonly string[] = [
  ...Object.keys(task), 'tasks', 'taskSettings', 'uiLanguage', 'uiTimezone', 'network', 'access', 'uploads', 'extensions', 'capabilities', 'safety', 'ecosystem.pluginsDir', 'ecosystem.trustedModules', 'ecosystem.modulesAtOnce', 'ecosystem.plazaFolders', 'downloads',
  'auth', 'home', 'notifications', 'profiles', 'proxy', 'engine', 'audit', 'netlog', 'schedules', 'collecting', 'assistant', 'updates', 'browser.ambientMouse.enabled', 'browser.ambientMouse.protectedSites', 'browser.ambientMouse.agentInactiveMinutes', 'browser.fastInputSites', 'browser.typing',
  'browser.allowPageScripts', 'browser.engine', 'browser.engineRules', 'browser.newProfileMode', 'browser.persona', 'browser.geo', 'browser.languages', 'browser.identityRules', 'browser.inputRules', 'browser.cadence',
  'browser.hygiene', 'browser.persistSessionCookies', 'browser.openHomeOnStartup', 'browser.navReadinessMs', 'browser.navCommitTimeoutMs', 'browser.gpuWatchMs'
];
/** Subscriptions and webhooks are credentials, so the shared configuration files cannot set them. */
export const RUNTIME_ONLY_SETTINGS: readonly string[] = ['network', 'notifications'];
