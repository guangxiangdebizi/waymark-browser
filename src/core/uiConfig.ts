import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';

/**
 * Declarative Multi-User Adaptive UI Registry.
 *
 * One Waymark application serves three distinct personas without per-page special-casing:
 * - `simple`: Minimalist consumer/delegation surface — clean collapsed toolbar icon, hidden technical telemetry,
 *   side drawer auto-hidden unless human help is needed, destructive actions kept out of accidental click paths.
 * - `standard`: Default balanced AI-human collaboration cockpit — ergonomic defaults, capability-based hover tooltips,
 *   user-focus preservation (`focusPolicy: 'preserve-user'`) so background agent tabs never steal focus.
 * - `pro`: High-concurrency fleet operator surface — compact density, wide console, auto-collapsed background task
 *   groups above threshold, `on-demand` background thumbnails to protect main-thread latency, and live fleet HUD.
 */

export const UI_PRESETS = ['simple', 'standard', 'pro'] as const;
export type UiPreset = typeof UI_PRESETS[number];

export const TOOLBAR_STYLES = ['collapsed', 'icons', 'labeled'] as const;
export type ToolbarStyle = typeof TOOLBAR_STYLES[number];

export const UI_DENSITIES = ['comfortable', 'compact'] as const;
export type UiDensity = typeof UI_DENSITIES[number];

/** `auto`: as many columns as there is room for, and text at a width one can read; `normal`: one calm column; `wide`: all of the room. */
export const CONSOLE_WIDTHS = ['auto', 'normal', 'wide'] as const;
export type ConsoleWidth = typeof CONSOLE_WIDTHS[number];

export const FOCUS_POLICIES = ['preserve-user', 'follow-agent'] as const;
export type FocusPolicy = typeof FOCUS_POLICIES[number];

export const THUMBNAIL_POLICIES = ['auto', 'always', 'on-demand'] as const;
export type ThumbnailPolicy = typeof THUMBNAIL_POLICIES[number];

export const UI_MODULE_KEYS = [
  'assistant',
  'insights',
  'skills',
  'agents',
  'networkCard',
  'ambientToggle',
  'fleetHud',
  'behaviorAdvisor',
] as const;
export type UiModuleKey = typeof UI_MODULE_KEYS[number];

export interface UiModuleDefinition {
  id: UiModuleKey;
  surface: 'console-nav' | 'shell-panel' | 'console-home';
  titleZh: string;
  titleEn: string;
  descriptionZh: string;
  descriptionEn: string;
  defaultsByPreset: Record<UiPreset, boolean>;
}

export const UI_MODULE_REGISTRY: readonly UiModuleDefinition[] = [
  {
    id: 'assistant', surface: 'console-nav',
    titleZh: '助手', titleEn: 'Assistant',
    descriptionZh: '控制台里的对话：接上一个模型，说一句话就开始做。',
    descriptionEn: 'The conversation inside the console: connect a model, say what you want, and it is done.',
    defaultsByPreset: { simple: true, standard: true, pro: true },
  },
  {
    id: 'insights', surface: 'console-nav',
    titleZh: '数据与省 Token 面板', titleEn: 'Insights & Token Savings',
    descriptionZh: '展示动作成功率、验证码本地拦截与五层省 Token 账单。',
    descriptionEn: 'Action success rates, local CAPTCHA triage and token-saving breakdown.',
    defaultsByPreset: { simple: false, standard: true, pro: true },
  },
  {
    id: 'skills', surface: 'console-nav',
    titleZh: '可复用技能库', titleEn: 'Reusable Skills',
    descriptionZh: '将已完成的任务固化为可复用的声明式技能。',
    descriptionEn: 'Turn completed browser tasks into reusable skills.',
    defaultsByPreset: { simple: false, standard: true, pro: true },
  },
  {
    id: 'agents', surface: 'console-nav',
    titleZh: '已连接的 AI 管理', titleEn: 'Connected AI Clients',
    descriptionZh: '一键配置 Claude Code、Codex、Cursor 等 MCP 客户端。',
    descriptionEn: 'One-click MCP setup for Claude Code, Codex, Cursor and custom agents.',
    defaultsByPreset: { simple: true, standard: true, pro: true },
  },
  {
    id: 'networkCard', surface: 'shell-panel',
    titleZh: '侧栏出口与代理卡片', titleEn: 'Side-Panel Egress Card',
    descriptionZh: '在侧边栏实时显示当前 Profile 的代理路由、国内外出口与 TUN 提示。',
    descriptionEn: 'Show current profile proxy route, domestic/international egress and TUN status.',
    defaultsByPreset: { simple: false, standard: true, pro: true },
  },
  {
    id: 'ambientToggle', surface: 'shell-panel',
    titleZh: '空闲游走与细粒度筛选', titleEn: 'Ambient Drift & Raw Filters',
    descriptionZh: '在侧栏时间线开放空闲指针游走开关与动作类别筛选。',
    descriptionEn: 'Show idle pointer drift toggle and action filter chips in the side panel.',
    defaultsByPreset: { simple: false, standard: true, pro: true },
  },
  {
    id: 'fleetHud', surface: 'console-home',
    titleZh: '高并发舰队实时态势条', titleEn: 'Fleet Concurrency & Health HUD',
    descriptionZh: '在控制台主页实时显示并发导航槽位、队列深度、事件循环延迟与内存健康。',
    descriptionEn: 'Live HUD on Console Home showing navigation slots, queue depth, event-loop lag and memory.',
    defaultsByPreset: { simple: false, standard: false, pro: true },
  },
  {
    id: 'behaviorAdvisor', surface: 'console-home',
    titleZh: '本机零隐私习惯优化建议', titleEn: 'Local Zero-Privacy UI Advisor',
    descriptionZh: '基于本机脱敏交互统计（零网址/零内容）主动提示界面精简与高并发防卡顿优化。',
    descriptionEn: 'Proactive ergonomic & concurrency suggestions from strictly local zero-privacy UI telemetry.',
    defaultsByPreset: { simple: true, standard: true, pro: true },
  },
] as const;

export const GUIDANCE = ['auto', 'always', 'never'] as const;
export interface UiBehaviorPrefs {
  enabled: boolean;
  cooldownHours: number;
}

export interface UiConfig {
  preset: UiPreset;
  toolbarActions: ToolbarStyle;
  density: UiDensity;
  consoleWidth: ConsoleWidth;
  guidance: typeof GUIDANCE[number];
  focusPolicy: FocusPolicy;
  thumbnailPolicy: ThumbnailPolicy;
  autoOpenPanel: boolean;
  autoCollapseThreshold: number;
  modules: Record<UiModuleKey, boolean>;
  behavior: UiBehaviorPrefs;
  updatedAt: string;
}

export type UiConfigPatch = {
  preset?: UiPreset;
  toolbarActions?: ToolbarStyle;
  density?: UiDensity;
  consoleWidth?: ConsoleWidth;
  guidance?: UiConfig['guidance'];
  focusPolicy?: FocusPolicy;
  thumbnailPolicy?: ThumbnailPolicy;
  autoOpenPanel?: boolean;
  autoCollapseThreshold?: number;
  modules?: Partial<Record<UiModuleKey, boolean>>;
  behavior?: Partial<UiBehaviorPrefs>;
};

export function presetUiConfig(preset: UiPreset = 'standard', now = new Date().toISOString()): UiConfig {
  const modules = Object.fromEntries(
    UI_MODULE_REGISTRY.map(mod => [mod.id, mod.defaultsByPreset[preset]])
  ) as Record<UiModuleKey, boolean>;
  if (preset === 'simple') {
    return {
      preset: 'simple',
      guidance: 'auto',
      toolbarActions: 'collapsed',
      density: 'comfortable',
      consoleWidth: 'auto',
      focusPolicy: 'preserve-user',
      thumbnailPolicy: 'auto',
      autoOpenPanel: false,
      autoCollapseThreshold: 10,
      modules,
      behavior: { enabled: true, cooldownHours: 72 },
      updatedAt: now,
    };
  }
  if (preset === 'pro') {
    return {
      preset: 'pro',
      guidance: 'auto',
      toolbarActions: 'icons',
      density: 'compact',
      consoleWidth: 'wide',
      focusPolicy: 'preserve-user',
      thumbnailPolicy: 'on-demand',
      autoOpenPanel: true,
      autoCollapseThreshold: 12,
      modules,
      behavior: { enabled: true, cooldownHours: 72 },
      updatedAt: now,
    };
  }
  return {
    preset: 'standard',
    guidance: 'auto',
    toolbarActions: 'collapsed',
    density: 'comfortable',
    consoleWidth: 'auto',
    focusPolicy: 'preserve-user',
    thumbnailPolicy: 'auto',
    autoOpenPanel: true,
    autoCollapseThreshold: 0,
    modules,
    behavior: { enabled: true, cooldownHours: 72 },
    updatedAt: now,
  };
}

const isEnum = <T extends string>(list: readonly T[], val: unknown): val is T =>
  typeof val === 'string' && (list as readonly string[]).includes(val);

function applyScalarUiPatch(base: UiConfig, raw: Record<string, unknown>, strict: boolean): void {
  const assignEnum = <K extends 'toolbarActions' | 'density' | 'consoleWidth' | 'guidance' | 'focusPolicy' | 'thumbnailPolicy'>(
    key: K, list: readonly UiConfig[K][]
  ) => {
    if (raw[key] === undefined) return;
    if (isEnum(list as readonly string[], raw[key])) base[key] = raw[key] as UiConfig[K];
    else if (strict) throw new Error(`${key} must be one of: ${list.join(', ')}`);
  };
  assignEnum('toolbarActions', TOOLBAR_STYLES);
  assignEnum('density', UI_DENSITIES);
  assignEnum('consoleWidth', CONSOLE_WIDTHS);
  assignEnum('guidance', GUIDANCE);
  assignEnum('focusPolicy', FOCUS_POLICIES);
  assignEnum('thumbnailPolicy', THUMBNAIL_POLICIES);
  if (raw.autoOpenPanel !== undefined) {
    if (typeof raw.autoOpenPanel === 'boolean') base.autoOpenPanel = raw.autoOpenPanel;
    else if (strict) throw new Error('autoOpenPanel must be boolean');
  }
  if (raw.autoCollapseThreshold !== undefined) {
    const n = Number(raw.autoCollapseThreshold);
    if (Number.isInteger(n) && n >= 0 && n <= 500) base.autoCollapseThreshold = n;
    else if (strict) throw new Error('autoCollapseThreshold must be an integer between 0 and 500');
  }
}

function applyModulesAndBehaviorPatch(base: UiConfig, raw: Record<string, unknown>, strict: boolean): void {
  if (raw.modules !== undefined) {
    if (!raw.modules || typeof raw.modules !== 'object' || Array.isArray(raw.modules)) {
      if (strict) throw new Error('modules must be an object');
    } else {
      for (const [key, val] of Object.entries(raw.modules as Record<string, unknown>)) {
        if (!isEnum(UI_MODULE_KEYS, key)) { if (strict) throw new Error(`Unknown UI module: ${key}`); continue; }
        if (typeof val === 'boolean') base.modules[key] = val;
        else if (strict) throw new Error(`modules.${key} must be boolean`);
      }
    }
  }
  if (raw.behavior !== undefined) {
    if (!raw.behavior || typeof raw.behavior !== 'object' || Array.isArray(raw.behavior)) {
      if (strict) throw new Error('behavior must be an object');
    } else {
      const b = raw.behavior as Record<string, unknown>;
      if (b.enabled !== undefined) {
        if (typeof b.enabled === 'boolean') base.behavior.enabled = b.enabled;
        else if (strict) throw new Error('behavior.enabled must be boolean');
      }
      if (b.cooldownHours !== undefined) {
        const h = Number(b.cooldownHours);
        if (Number.isFinite(h) && h >= 0 && h <= 8760) base.behavior.cooldownHours = h;
        else if (strict) throw new Error('behavior.cooldownHours must be between 0 and 8760');
      }
    }
  }
}

export function mergeUiConfig(current: UiConfig, patch: unknown, strict = false): UiConfig {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    if (strict) throw new Error('UI config patch must be a JSON object');
    return current;
  }
  const raw = patch as Record<string, unknown>;
  let base: UiConfig = { ...current, modules: { ...current.modules }, behavior: { ...current.behavior } };
  if (raw.preset !== undefined) {
    if (!isEnum(UI_PRESETS, raw.preset)) {
      if (strict) throw new Error(`preset must be one of: ${UI_PRESETS.join(', ')}`);
    } else {
      base = { ...presetUiConfig(raw.preset), behavior: base.behavior, guidance: base.guidance };
    }
  }
  applyScalarUiPatch(base, raw, strict);
  applyModulesAndBehaviorPatch(base, raw, strict);
  base.updatedAt = new Date().toISOString();
  return base;
}

export function uiConfigPathFor(settingsFile: string): string {
  return join(dirname(resolve(settingsFile)), 'ui-config.json');
}

/** The form of the file. The first one has no number. */
const FORM = 2;

/** 0.41 rewrites only fields it knows, even for an unrelated change. The current file always wins; only an
 * unversioned rewrite needs the settings the older console could not express. */
function rollbackValues({ preset, consoleWidth, guidance, modules }: UiConfig) {
  return { form: FORM, preset, consoleWidth, guidance, assistant: modules.assistant };
}

function afterLegacySave(config: UiConfig, raw: Record<string, unknown>, saved: unknown) {
  const before = saved as Partial<ReturnType<typeof rollbackValues>> | null;
  if (before?.form !== FORM || !isEnum(UI_PRESETS, before.preset) || !isEnum(CONSOLE_WIDTHS, before.consoleWidth)) {
    // 0.41 saved every default. Standard and simple inherited "normal" before there was a choice of auto.
    if (config.preset !== 'pro' && config.consoleWidth === 'normal') config.consoleWidth = 'auto';
    return;
  }
  if (raw.guidance === undefined && isEnum(GUIDANCE, before.guidance)) config.guidance = before.guidance;
  if ((raw.modules as Record<string, unknown> | undefined)?.assistant === undefined && typeof before.assistant === 'boolean') config.modules.assistant = before.assistant;
  const legacyDefault = before.preset === 'pro' ? 'wide' : 'normal';
  if (before.preset === config.preset && before.consoleWidth === 'auto' && config.consoleWidth === legacyDefault) config.consoleWidth = 'auto';
}

export class UiConfigStore {
  private current: UiConfig;
  private readonly filePath: string;
  private readonly rollbackPath: string;
  private readonly listeners = new Set<(config: UiConfig) => void>();

  constructor(settingsFile: string) {
    this.filePath = uiConfigPathFor(settingsFile);
    this.rollbackPath = join(dirname(this.filePath), 'ui-rollback.json');
    this.current = this.load();
  }

  private rollback(): unknown {
    try { return JSON.parse(readFileSync(this.rollbackPath, 'utf8')); } catch { return undefined; }
  }

  private keepForRollback(next: UiConfig) {
    const text = JSON.stringify(rollbackValues(next));
    if (JSON.stringify(this.rollback()) === text) return;
    // A failed projection never reverts a completed save. The next open repairs it from the versioned file.
    try { atomicWriteFileSync(this.rollbackPath, text, { mode: 0o600 }); }
    catch { console.warn('Waymark: UI settings saved, but could not preserve new options across a downgrade.'); }
  }

  private load(): UiConfig {
    const base = presetUiConfig('standard');
    if (!existsSync(this.filePath)) return base;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      const merged = mergeUiConfig(base, parsed, false);
      if (typeof parsed?.updatedAt === 'string') merged.updatedAt = parsed.updatedAt;
      if (parsed?.form === FORM) this.keepForRollback(merged);
      else if (!(parsed?.form >= FORM) && parsed) afterLegacySave(merged, parsed, this.rollback());
      return merged;
    } catch {
      return base;
    }
  }

  get(): UiConfig {
    return structuredClone(this.current);
  }

  update(patch: unknown, strict = true): UiConfig {
    const next = mergeUiConfig(this.current, patch, strict);
    this.persist(next);
    return this.get();
  }

  reset(preset: UiPreset = 'standard'): UiConfig {
    if (!isEnum(UI_PRESETS, preset)) throw new Error(`preset must be one of: ${UI_PRESETS.join(', ')}`);
    const next = presetUiConfig(preset);
    this.persist(next);
    return this.get();
  }

  private persist(next: UiConfig): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    atomicWriteFileSync(this.filePath, JSON.stringify({ form: FORM, ...next }, null, 2), { mode: 0o600 });
    this.keepForRollback(next);
    this.current = next;
    const snap = this.get();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* listener isolation */ }
    }
  }

  subscribe(listener: (config: UiConfig) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  capabilities() {
    return {
      presets: [
        { id: 'simple', labelZh: '极简浏览与托管', labelEn: 'Simple Delegation', summary: 'Minimalist chrome, folded single-icon workspace button, technical controls hidden until needed.' },
        { id: 'standard', labelZh: '标准协同工作台', labelEn: 'Standard Cockpit', summary: 'Balanced default for interactive AI + human browsing with user-focus preservation.' },
        { id: 'pro', labelZh: '高并发极客舰队', labelEn: 'Pro Fleet Mode', summary: 'Compact density, wide console, auto-collapsed background tab groups, on-demand thumbnails & live Fleet HUD.' },
      ],
      options: {
        toolbarActions: TOOLBAR_STYLES,
        density: UI_DENSITIES,
        consoleWidth: CONSOLE_WIDTHS,
        guidance: GUIDANCE,
        focusPolicy: FOCUS_POLICIES,
        thumbnailPolicy: THUMBNAIL_POLICIES,
        autoCollapseThreshold: { min: 0, max: 500, description: 'Auto-collapse background agent task groups in tab strip when total tabs reach threshold (0 disables).' },
      },
      modules: UI_MODULE_REGISTRY,
      /** What each preset sets: the console marks what somebody has changed since. */
      defaults: Object.fromEntries(UI_PRESETS.map(preset => [preset, presetUiConfig(preset)])) as Record<UiPreset, UiConfig>,
      current: this.get(),
    };
  }
}
