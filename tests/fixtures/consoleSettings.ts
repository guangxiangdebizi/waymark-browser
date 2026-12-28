import { readdirSync, readFileSync } from 'node:fs';
import { createLocalCapabilities } from '../../src/capabilities/local.js';
import { CAPABILITY_SLOTS, fitsSlot } from '../../src/capabilities/slots.js';
import { loadConfig } from '../../src/config.js';
import { NOTIFY_EVENTS } from '../../src/core/notifications.js';
import { DEFAULT_SAFETY } from '../../src/core/safetyTypes.js';
import { mergeUiConfig, presetUiConfig, UI_PRESETS } from '../../src/core/uiConfig.js';
import { SETTING_DEFAULTS } from '../../src/http/settingDefaults.js';
import { builtinOf } from '../../src/browser/session/activeSlots.js';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** Every provider and example package that ships, as GET /api/plaza lists them, so the texts of the page are the real ones. */
export function plazaAnswer() {
  const registry = createLocalCapabilities(loadConfig('server', { quiet: true })), root = 'examples/plugins';
  const manifests = readdirSync(root).filter(name => name.endsWith('.waymark.json')).map(name => JSON.parse(readFileSync(`${root}/${name}`, 'utf8')));
  return {
    packages: manifests.map(manifest => ({ manifest, hash: 'a'.repeat(64), source: { kind: 'builtin' }, permissions: ['code', `slot:${manifest.capability.slot}`, ...(manifest.capability.dataEgress === 'remote' ? ['egress:remote'] : [])] })), requests: [] as unknown[],
    slots: CAPABILITY_SLOTS.map(slot => ({
      slot, active: builtinOf(slot), builtin: builtinOf(slot), userOwned: ['policy.safety', 'discriminator.risk'].includes(slot),
      providers: registry.list().filter(item => fitsSlot(slot, registry.get(item.id))).map(({ id, version, description, runtime }) => ({ id, version, description, runtime })),
      packages: manifests.filter(manifest => manifest.capability.slot === slot).map(({ id, name, description, version, capability }) => ({ id, name, description, version, provider: capability.provider, runtime: capability.runtime, dataEgress: capability.dataEgress, egressNote: capability.egressNote, permissions: [], source: 'builtin', active: false, failures: [] }))
    }))
  };
}

/** What the settings ask a Waymark, answered with the shapes and the defaults of the real one; a saved value is kept. */
export function settingsAnswers(language: string, load: { theme: string; ui: object; accounts: unknown[]; signIns: unknown[] }) {
  const { safety: _safety, signIns: _signIns, notifyEvents, ...plain } = SETTING_DEFAULTS;
  const settings = { ...plain, uiLanguage: language, theme: load.theme, defaults: SETTING_DEFAULTS, profiles: load.accounts, configProtectedSites: ['bank.example'], settingsFile: 'C:/Users/somebody/.waymark/data/electron-settings.json' } as Record<string, unknown>;
  const answers: Record<string, unknown> = {
    settings, plaza: plazaAnswer(), 'plaza/ui-slots': [{ id: 'runs', package: 'example.cards', place: 'capabilities', title: 'Runs today', kind: 'metric', metric: { endpoint: '/api/summary', field: 'working', unit: 'runs' } }],
    'ui-config': mergeUiConfig(presetUiConfig('standard'), load.ui), safety: { config: { ...DEFAULT_SAFETY } },
    'sign-ins': { enabled: true, autoSave: true, approval: 'auto', available: true, accounts: load.signIns },
    notifications: { limit: 5, channels: [{ name: 'Operations', type: 'feishu', label: 'Feishu', server: 'open.feishu.cn', last: { ok: true, at: ago(300) } }, { name: 'Phone', type: 'bark', label: 'Bark', server: 'api.day.app', last: { ok: false, at: ago(90), error: 'HTTP 404' } }], events: [...notifyEvents], allEvents: [...NOTIFY_EVENTS], types: [] },
    storage: { counting: false, countedAt: new Date().toISOString(), totalBytes: 5_300_000_000, screenshotsBytes: 3_100_000_000, recordingsBytes: 1_800_000_000, auditBytes: 400_000_000, historyDays: 30 },
    state: { app: '0.36.0', counting: false, countedAt: new Date().toISOString(), now: { items: [['settings', { profiles: 11, feeds: 2, nodes: 1 }], ['cookies', { cookies: 4210 }], ['schedules', { schedules: 6 }], ['tokens', { tokens: 1 }], ['skills', { skills: 3 }], ['scripts', { scripts: 9 }]].map(([id, counts]) => ({ id, counts, place: 'C:/Users/somebody/.waymark/data/electron-settings.json' })) }, upgrades: [{ from: '0.35.1', to: '0.36.0', at: ago(600) }] }
  };
  answers['ui-config/capabilities'] = { defaults: Object.fromEntries(UI_PRESETS.map(preset => [preset, presetUiConfig(preset)])) };
  /** Keeps what the page saves and answers as the server does; undefined for anything else. */
  const save = (path: string, body: Record<string, unknown>): unknown => {
    if (path === 'settings') { const { slots, ambientMouseEnabled, ...rest } = body; Object.assign(settings, rest, ambientMouseEnabled === undefined ? {} : { ambientMouseEnabled }); for (const [slot, active] of Object.entries(slots ?? {})) (answers.plaza as ReturnType<typeof plazaAnswer>).slots.find(item => item.slot === slot)!.active = active as string; return { ok: true, ...settings }; }
    if (path === 'ui-config') { answers[path] = mergeUiConfig(answers[path] as ReturnType<typeof presetUiConfig>, body); return { ok: true, config: answers[path] }; }
    if (path === 'safety') { const { config } = answers.safety as { config: object }; Object.assign(config, body); return { ok: true, config }; }
    if (path === 'sign-ins') return Object.assign(answers[path] as object, body);
    if (path === 'notifications' && body.action === 'events') return Object.assign(answers[path] as object, { events: body.events });
    return undefined;
  };
  return { answers, save };
}
