import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import type { UiConfig, UiConfigPatch } from '../core/uiConfig.js';

export const UI_BEHAVIOR_EVENTS = [
  'window_focus',
  'tab_switch',
  'panel_toggle',
  'panel_quick_close',
  'toolbar_menu_open',
  'group_collapse',
  'console_route',
  'takeover_click',
  'preset_change',
] as const;

export type UiBehaviorEventType = typeof UI_BEHAVIOR_EVENTS[number];

export interface UiBehaviorEvent {
  ts: string;
  release?: string;
  type: UiBehaviorEventType;
  target?: string;
  concurrentTabs?: number;
  lagMs?: number;
  durationMs?: number;
}

export interface UiBehaviorSuggestion {
  id: string;
  title: string;
  reason: string;
  evidence: Record<string, number | string>;
  patch: UiConfigPatch;
}

export interface UiBehaviorInsights {
  totalEvents: number;
  windowFocusCount: number;
  maxConcurrentTabsSeen: number;
  focusP90LagMs: number;
  countsByType: Record<string, number>;
  routeCounts: Record<string, number>;
  suggestions: UiBehaviorSuggestion[];
}

interface AckEntry {
  action: 'accepted' | 'dismissed';
  at: string;
}

const SAFE_TARGET = /^[a-z0-9_:/-]{1,32}$/i;
const MAX_ENTRIES = 5000;
/** The file may hold so many more before it is written anew, or every click would rewrite all of it from then on (#484). */
const REWRITE_AFTER = 1000;
const RETENTION_MS = 30 * 86_400_000;
const DISMISS_COOLDOWN_MS = 7 * 86_400_000;

function sanitizeEvent(input: unknown, nowMs: number): UiBehaviorEvent | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  // Privacy invariant: reject payloads carrying URLs, titles, queries, or arbitrary text keys.
  for (const forbidden of ['url', 'href', 'title', 'query', 'q', 'text', 'selector', 'cookie']) {
    if (raw[forbidden] !== undefined) return undefined;
  }
  const type = typeof raw.type === 'string' && (UI_BEHAVIOR_EVENTS as readonly string[]).includes(raw.type)
    ? (raw.type as UiBehaviorEventType)
    : undefined;
  if (!type) return undefined;
  const target = typeof raw.target === 'string' && SAFE_TARGET.test(raw.target) ? raw.target.toLowerCase() : undefined;
  const clampNum = (val: unknown, max: number) =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.min(max, Math.round(val)) : undefined;
  return {
    ts: new Date(nowMs).toISOString(),
    type,
    ...(target ? { target } : {}),
    ...(clampNum(raw.concurrentTabs, 2000) !== undefined ? { concurrentTabs: clampNum(raw.concurrentTabs, 2000) } : {}),
    ...(clampNum(raw.lagMs, 60_000) !== undefined ? { lagMs: clampNum(raw.lagMs, 60_000) } : {}),
    ...(clampNum(raw.durationMs, 3_600_000) !== undefined ? { durationMs: clampNum(raw.durationMs, 3_600_000) } : {}),
  };
}

function percentile90(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
}

/**
 * Issue #22: Zero-privacy local UI interaction & concurrency-friction tracker.
 * Stores strictly whitelisted structural counters/latencies (never URLs, titles, or content) in `ui-behavior.jsonl`
 * and derives deterministic UI adaptation suggestions.
 */
export class UiBehaviorTracker {
  private readonly filePath: string;
  private readonly ackPath: string;
  private events: UiBehaviorEvent[] = [];
  private acks: Record<string, AckEntry> = {};
  private pendingLines: string[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  /** How many lines the file has, or will have when what waits is written. */
  private lines = 0;

  constructor(directory: string, private readonly now = () => Date.now()) {
    const dir = resolve(directory);
    mkdirSync(dir, { recursive: true });
    this.filePath = resolve(dir, 'ui-behavior.jsonl');
    this.ackPath = resolve(dir, 'ui-behavior-ack.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const cutoff = this.now() - RETENTION_MS;
    if (existsSync(this.filePath)) {
      try {
        const lines = readFileSync(this.filePath, 'utf8').split('\n').filter(Boolean);
        this.lines = lines.length;
        const loaded: UiBehaviorEvent[] = [];
        for (const line of lines.slice(-MAX_ENTRIES)) {
          try {
            const parsed = JSON.parse(line) as UiBehaviorEvent;
            if (parsed && typeof parsed.ts === 'string' && Date.parse(parsed.ts) >= cutoff && (UI_BEHAVIOR_EVENTS as readonly string[]).includes(parsed.type)) {
              loaded.push(parsed);
            }
          } catch { /* skip malformed line */ }
        }
        this.events = loaded;
      } catch { this.events = []; }
    }
    if (existsSync(this.ackPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.ackPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) this.acks = parsed as Record<string, AckEntry>;
      } catch { this.acks = {}; }
    }
  }

  /** Shared across the browsers of one installation. Only server-supplied versions enter the record. */
  visit(input: unknown, release: string) {
    const now = this.now();
    const sanitized = sanitizeEvent(input, now);
    if (sanitized?.type !== 'console_route' || !sanitized.target) return;
    const { target } = sanitized;
    const prior = this.events.filter(e => e.type === 'console_route' && Date.parse(e.ts) <= now && Date.parse(e.ts) >= now - RETENTION_MS);
    const here = prior.filter(e => e.target === target);
    const last = prior.at(-1), previous = here.at(-1);
    this.record(sanitized, release);
    // Five visits is the existing console default. A return on a different day is stronger evidence than refreshes.
    const days = new Set(here.map(e => e.ts.slice(0, 10))).size;
    const stage = !here.length ? 'new' : days > 1 || here.length >= 5 ? 'settled' : 'familiar';
    const awaySince = last && now - Date.parse(last.ts) >= 3 * 86_400_000 ? last.ts : undefined;
    const upgraded = previous && previous.release !== release && /^0\.42\./.test(release) &&
      (!previous.release || /^0\.(?:[0-9]|[1-3]\d|4[01])\./.test(previous.release));
    return { stage, visits: here.length, days, awaySince, ...(upgraded ? { news: '0.42' } : {}) };
  }

  record(input: unknown, release?: string): UiBehaviorEvent | undefined {
    const event = sanitizeEvent(input, this.now());
    if (!event) return undefined;
    if (release && event.type === 'console_route') event.release = release;
    this.events.push(event);
    if (this.events.length > MAX_ENTRIES) this.events = this.events.slice(-MAX_ENTRIES);
    if (++this.lines > MAX_ENTRIES + REWRITE_AFTER) this.compactSync();
    else {
      this.pendingLines.push(JSON.stringify(event) + '\n');
      this.scheduleFlush();
    }
    return event;
  }

  recordBatch(items: unknown[]): number {
    let accepted = 0;
    for (const item of items.slice(0, 100)) if (this.record(item)) accepted++;
    return accepted;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, 200);
    this.flushTimer.unref?.();
  }

  async flush(): Promise<void> {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    if (this.flushing) await this.flushing;
    if (!this.pendingLines.length) return;
    const chunk = this.pendingLines.join('');
    this.pendingLines = [];
    mkdirSync(dirname(this.filePath), { recursive: true });
    const run = (async () => {
      const handle = await open(this.filePath, 'a', 0o600);
      try { await handle.write(chunk, undefined, 'utf8'); }
      finally { await handle.close(); }
    })().catch(() => undefined);
    this.flushing = run;
    await run;
    if (this.flushing === run) this.flushing = undefined;
  }

  private compactSync(): void {
    this.pendingLines = [];
    const cutoff = this.now() - RETENTION_MS;
    this.events = this.events.filter(e => Date.parse(e.ts) >= cutoff).slice(-MAX_ENTRIES);
    this.lines = this.events.length;
    const body = this.events.map(e => JSON.stringify(e)).join('\n') + (this.events.length ? '\n' : '');
    try { atomicWriteFileSync(this.filePath, body, { mode: 0o600 }); } catch { /* best-effort */ }
  }

  acknowledge(suggestionId: string, action: 'accepted' | 'dismissed'): void {
    if (!SAFE_TARGET.test(suggestionId)) return;
    this.acks[suggestionId] = { action, at: new Date(this.now()).toISOString() };
    try { atomicWriteFileSync(this.ackPath, JSON.stringify(this.acks, null, 2) + '\n', { mode: 0o600 }); } catch { /* best-effort */ }
  }

  clear(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = undefined; }
    this.pendingLines = [];
    this.events = [];
    this.lines = 0;
    this.acks = {};
    rmSync(this.filePath, { force: true });
    rmSync(this.ackPath, { force: true });
  }

  private isSuppressed(id: string, cooldownHours: number): boolean {
    const ack = this.acks[id];
    if (!ack) return false;
    if (ack.action === 'accepted') return true;
    const cooldownMs = Math.max(0, cooldownHours) * 3_600_000 || DISMISS_COOLDOWN_MS;
    return this.now() - Date.parse(ack.at) < cooldownMs;
  }

  insights(uiConfig: UiConfig): UiBehaviorInsights {
    const cutoff = this.now() - RETENTION_MS;
    const recent = this.events.filter(e => Date.parse(e.ts) >= cutoff);
    const countsByType: Record<string, number> = {};
    const routeCounts: Record<string, number> = {};
    const focusLags: number[] = [];
    let maxConcurrentTabsSeen = 0;
    let highConcurrencySamples = 0;

    for (const ev of recent) {
      countsByType[ev.type] = (countsByType[ev.type] ?? 0) + 1;
      if (ev.type === 'console_route' && ev.target) routeCounts[ev.target] = (routeCounts[ev.target] ?? 0) + 1;
      if (ev.concurrentTabs !== undefined) {
        if (ev.concurrentTabs > maxConcurrentTabsSeen) maxConcurrentTabsSeen = ev.concurrentTabs;
        if (ev.concurrentTabs >= 12) highConcurrencySamples++;
      }
      if (ev.type === 'window_focus' && ev.lagMs !== undefined) focusLags.push(ev.lagMs);
    }

    const focusP90LagMs = percentile90(focusLags);
    const suggestions = uiConfig.behavior.enabled && uiConfig.modules.behaviorAdvisor !== false
      ? this.buildSuggestions(uiConfig, { total: recent.length, countsByType, routeCounts, maxConcurrentTabsSeen, highConcurrencySamples, focusP90LagMs })
      : [];

    return {
      totalEvents: recent.length,
      windowFocusCount: countsByType.window_focus ?? 0,
      maxConcurrentTabsSeen,
      focusP90LagMs,
      countsByType,
      routeCounts,
      suggestions,
    };
  }

  private buildSuggestions(
    cfg: UiConfig,
    stats: {
      total: number;
      countsByType: Record<string, number>;
      routeCounts: Record<string, number>;
      maxConcurrentTabsSeen: number;
      highConcurrencySamples: number;
      focusP90LagMs: number;
    }
  ): UiBehaviorSuggestion[] {
    const out: UiBehaviorSuggestion[] = [];
    const cooldown = cfg.behavior.cooldownHours;
    const needsFleetTuning = cfg.thumbnailPolicy === 'always' || cfg.autoCollapseThreshold === 0 || cfg.focusPolicy !== 'preserve-user';
    if (needsFleetTuning && !this.isSuppressed('high-concurrency-fleet', cooldown) && (stats.highConcurrencySamples >= 3 || (stats.maxConcurrentTabsSeen >= 8 && stats.focusP90LagMs >= 80))) {
      out.push({
        id: 'high-concurrency-fleet',
        title: 'Enable high-concurrency Fleet isolation',
        reason: 'You regularly run 12+ concurrent tabs; throttling background thumbnails and auto-collapsing background agent groups keeps clicking into Waymark instant.',
        evidence: { maxConcurrentTabs: stats.maxConcurrentTabsSeen, highConcurrencySamples: stats.highConcurrencySamples, focusP90LagMs: stats.focusP90LagMs },
        patch: {
          focusPolicy: 'preserve-user',
          thumbnailPolicy: 'on-demand',
          autoCollapseThreshold: 12,
          modules: { fleetHud: true },
        },
      });
    }
    const quickCloses = stats.countsByType.panel_quick_close ?? 0;
    if (cfg.autoOpenPanel && quickCloses >= 3 && !this.isSuppressed('disable-auto-open-panel', cooldown)) {
      out.push({
        id: 'disable-auto-open-panel',
        title: 'Stop auto-opening the Agent side panel',
        reason: `You closed the side panel within 1.5s of it opening ${quickCloses} times.`,
        evidence: { quickCloseCount: quickCloses },
        patch: { autoOpenPanel: false },
      });
    }
    const menuOpens = stats.countsByType.toolbar_menu_open ?? 0;
    if (cfg.toolbarActions === 'collapsed' && menuOpens >= 8 && !this.isSuppressed('expand-toolbar-icons', cooldown)) {
      out.push({
        id: 'expand-toolbar-icons',
        title: 'Pin workspace tools directly on the toolbar',
        reason: `You opened the folded workspace menu ${menuOpens} times; showing one-click icons saves a step.`,
        evidence: { toolbarMenuOpens: menuOpens },
        patch: { toolbarActions: 'icons' },
      });
    }
    const proRoutes = (stats.routeCounts.agents ?? 0) + (stats.routeCounts.insights ?? 0) + (stats.routeCounts.audit ?? 0);
    if (cfg.preset === 'standard' && stats.total >= 15 && proRoutes === 0 && !this.isSuppressed('switch-to-simple-preset', cooldown)) {
      out.push({
        id: 'switch-to-simple-preset',
        title: 'Switch to Simple focus preset',
        reason: 'You have not used Agents, Insights, or Audit views recently; Simple mode declutters the workspace.',
        evidence: { interactions: stats.total, advancedRouteVisits: proRoutes },
        patch: { preset: 'simple' },
      });
    }
    return out;
  }
}
