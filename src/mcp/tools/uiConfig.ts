import { z } from 'zod';
import {
  CONSOLE_WIDTHS,
  GUIDANCE,
  FOCUS_POLICIES,
  THUMBNAIL_POLICIES,
  TOOLBAR_STYLES,
  UI_DENSITIES,
  UI_MODULE_KEYS,
  UI_PRESETS,
  type UiConfig,
  type UiConfigPatch,
  type UiPreset,
} from '../../core/uiConfig.js';
import { usage } from '../../errors.js';
import type { ToolContext } from './context.js';

const modulesSchema = z.object(
  Object.fromEntries(UI_MODULE_KEYS.map(key => [key, z.boolean().optional()])) as Record<typeof UI_MODULE_KEYS[number], z.ZodOptional<z.ZodBoolean>>
).optional();

export function registerUiConfigTool({ server, runtime, wrap, behaviorTracker }: ToolContext): void {
  server.registerTool('ui_config', {
    description: 'Inspect or customize Waymark\'s adaptive multi-user UI live without page reload, or inspect local zero-privacy UI behavior insights. Actions: "get" (current UI config), "capabilities" (available presets simple/standard/pro, modules, and options), "update" (apply preset and/or module/ergonomic overrides live), "reset" (restore standard or chosen preset), "insights" (the suggestions Waymark derived on this computer; the counts behind them stay local), "acknowledge" (record accepted/dismissed suggestion, optionally applying its patch). Focus policy and behaviour recording change only in Waymark\'s own settings.',
    inputSchema: {
      action: z.enum(['get', 'capabilities', 'update', 'reset', 'insights', 'acknowledge']).optional(),
      preset: z.enum(UI_PRESETS).optional(),
      toolbarActions: z.enum(TOOLBAR_STYLES).optional(),
      density: z.enum(UI_DENSITIES).optional(),
      consoleWidth: z.enum(CONSOLE_WIDTHS).optional(),
      guidance: z.enum(GUIDANCE).optional(),
      focusPolicy: z.enum(FOCUS_POLICIES).optional(),
      thumbnailPolicy: z.enum(THUMBNAIL_POLICIES).optional(),
      autoOpenPanel: z.boolean().optional(),
      autoCollapseThreshold: z.number().int().min(0).max(500).optional(),
      modules: modulesSchema,
      behaviorEnabled: z.boolean().optional(),
      suggestionId: z.string().min(1).max(40).optional(),
      decision: z.enum(['accepted', 'dismissed']).optional(),
      applySuggestion: z.boolean().optional(),
    },
  }, wrap('ui_config', async args => {
    const store = runtime.getUiConfigStore();
    const action = args.action ?? (hasPatchFields(args) ? 'update' : 'get');
    if (action === 'get') return store.get();
    if (action === 'capabilities') return store.capabilities();
    if (action === 'reset') {
      const config = store.update({ preset: (args.preset ?? 'standard') as UiPreset, ...userOwned(store.get()) }, true);
      runtime.audit.record({ action: 'settings.ui_config', status: 'info', detail: { reset: true, preset: config.preset } });
      return { ok: true, config };
    }
    if (action === 'update') {
      const patch = buildPatchFromArgs(args);
      if (patch.focusPolicy !== undefined || patch.behavior !== undefined) {
        throw usage('focusPolicy and behaviorEnabled change only from Waymark settings on this computer; ui_config may change layout and modules.', { action: 'update', preset: 'pro' });
      }
      const config = store.update({ ...patch, ...userOwned(store.get()) }, true);
      runtime.audit.record({ action: 'settings.ui_config', status: 'info', detail: patch as Record<string, unknown> });
      return { ok: true, config };
    }
    if (!behaviorTracker) return { ok: false, error: 'Behavior tracker is not attached in this mode.' };
    if (action === 'insights') return { suggestions: behaviorTracker.insights(store.get()).suggestions.map(({ id, title, patch }) => ({ id, title, patch })) };
    if (!args.suggestionId || !args.decision) {
      throw usage('ui_config acknowledge requires suggestionId and decision ("accepted" | "dismissed").', { action: 'acknowledge', suggestionId: 'high-concurrency-fleet', decision: 'accepted', applySuggestion: true });
    }
    const match = args.applySuggestion !== false && args.decision === 'accepted'
      ? behaviorTracker.insights(store.get()).suggestions.find(s => s.id === args.suggestionId)
      : undefined;
    behaviorTracker.acknowledge(args.suggestionId, args.decision);
    const config = match ? store.update({ ...match.patch, ...userOwned(store.get()) }, false) : store.get();
    if (match) runtime.audit.record({ action: 'settings.ui_config', status: 'info', detail: { appliedSuggestion: args.suggestionId, preset: config.preset } });
    return { ok: true, suggestionId: args.suggestionId, decision: args.decision, applied: Boolean(match), config };
  }));
}

/** Who owns the keyboard and whether usage is recorded is the user's call: no preset, reset or suggestion over MCP moves them. */
const userOwned = ({ focusPolicy, behavior }: UiConfig): UiConfigPatch => ({ focusPolicy, behavior });

function hasPatchFields(args: Record<string, unknown>): boolean {
  return ['preset', 'toolbarActions', 'density', 'consoleWidth', 'guidance', 'focusPolicy', 'thumbnailPolicy', 'autoOpenPanel', 'autoCollapseThreshold', 'modules', 'behaviorEnabled']
    .some(k => args[k] !== undefined);
}

function buildPatchFromArgs(args: Record<string, unknown>): UiConfigPatch {
  const patch: UiConfigPatch = {};
  if (args.preset !== undefined) patch.preset = args.preset as UiPreset;
  if (args.toolbarActions !== undefined) patch.toolbarActions = args.toolbarActions as UiConfigPatch['toolbarActions'];
  if (args.density !== undefined) patch.density = args.density as UiConfigPatch['density'];
  if (args.consoleWidth !== undefined) patch.consoleWidth = args.consoleWidth as UiConfigPatch['consoleWidth'];
  if (args.guidance !== undefined) patch.guidance = args.guidance as UiConfigPatch['guidance'];
  if (args.focusPolicy !== undefined) patch.focusPolicy = args.focusPolicy as UiConfigPatch['focusPolicy'];
  if (args.thumbnailPolicy !== undefined) patch.thumbnailPolicy = args.thumbnailPolicy as UiConfigPatch['thumbnailPolicy'];
  if (args.autoOpenPanel !== undefined) patch.autoOpenPanel = Boolean(args.autoOpenPanel);
  if (args.autoCollapseThreshold !== undefined) patch.autoCollapseThreshold = Number(args.autoCollapseThreshold);
  if (args.modules && typeof args.modules === 'object') patch.modules = args.modules as UiConfigPatch['modules'];
  if (args.behaviorEnabled !== undefined) patch.behavior = { enabled: Boolean(args.behaviorEnabled) };
  return patch;
}
