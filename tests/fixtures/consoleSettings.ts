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
  const settings = {
    ...plain, uiLanguage: language, theme: load.theme, defaults: SETTING_DEFAULTS, profiles: load.accounts,
    newProfileMode: 'original', kernelStatus: 'unconfigured',
    configProtectedSites: ['bank.example'], settingsFile: 'C:/Users/somebody/.waymark/data/electron-settings.json'
  } as Record<string, unknown>;
  const answers: Record<string, unknown> = {
    settings, plaza: plazaAnswer(), 'plaza/ui-slots': [{ id: 'runs', package: 'example.cards', place: 'capabilities', title: 'Runs today', kind: 'metric', metric: { endpoint: '/api/summary', field: 'working', unit: 'runs' } }],
    'ui-config': mergeUiConfig(presetUiConfig('standard'), load.ui), safety: { config: { ...DEFAULT_SAFETY } },
    'sign-ins': { enabled: true, autoSave: true, approval: 'auto', available: true, accounts: load.signIns },
    notifications: { limit: 5, channels: [{ name: 'Operations', type: 'feishu', label: 'Feishu', server: 'open.feishu.cn', last: { ok: true, at: ago(300) } }, { name: 'Phone', type: 'bark', label: 'Bark', server: 'api.day.app', last: { ok: false, at: ago(90), error: 'HTTP 404' } }], events: [...notifyEvents], allEvents: [...NOTIFY_EVENTS], types: [] },
    updates: { version: '0.36.0', check: true, newer: false, latest: '0.36.0', askedAt: ago(200), automatic: { enabled: false, waiting: [] } },
    storage: { counting: false, countedAt: new Date().toISOString(), totalBytes: 5_300_000_000, screenshotsBytes: 3_100_000_000, recordingsBytes: 1_800_000_000, auditBytes: 400_000_000, historyDays: 30 },
    'storage/copies': { counting: false, countedAt: new Date().toISOString(), freedBytes: 13_900_000_000, keep: { releases: 2, backups: 3 }, always: null, last: null, kept: [], failed: [],
      removed: [...Array.from({ length: 21 }, (_, n) => ({ folder: `releases/0.${40 - n}.0-auto-${'c0ffee12'.repeat(2)}`, bytes: 606_000_000 })), ...['0.40.2-20261228-095327', '0.39.1-20261227-022838'].map(name => ({ folder: `instances/9563/backups/${name}`, bytes: 580_000_000 }))] },
    state: { app: '0.36.0', counting: false, countedAt: new Date().toISOString(), now: { items: [['settings', { profiles: 11, feeds: 2, nodes: 1 }], ['cookies', { cookies: 4210 }], ['schedules', { schedules: 6 }], ['tokens', { tokens: 1 }], ['skills', { skills: 3 }], ['scripts', { scripts: 9 }]].map(([id, counts]) => ({ id, counts, place: 'C:/Users/somebody/.waymark/data/electron-settings.json' })) }, upgrades: [{ from: '0.35.1', to: '0.36.0', at: ago(600) }] }
  };
  answers['ui-config/capabilities'] = { defaults: Object.fromEntries(UI_PRESETS.map(preset => [preset, presetUiConfig(preset)])) };
  /** Keeps what the page saves and answers as the server does; undefined for anything else. */
  const save = (path: string, body: Record<string, unknown>): unknown => {
    if (path === 'settings') { const { slots, ambientMouseEnabled, ...rest } = body; Object.assign(settings, rest, ambientMouseEnabled === undefined ? {} : { ambientMouseEnabled }); for (const [slot, active] of Object.entries(slots ?? {})) (answers.plaza as ReturnType<typeof plazaAnswer>).slots.find(item => item.slot === slot)!.active = active as string; return { ok: true, ...settings }; }
    if (path === 'ui-config') { answers[path] = mergeUiConfig(answers[path] as ReturnType<typeof presetUiConfig>, body); return { ok: true, config: answers[path] }; }
    if (path === 'safety') { const { config } = answers.safety as { config: object }; Object.assign(config, body); return { ok: true, config }; }
    if (path === 'sign-ins') return Object.assign(answers[path] as object, body);
    if (path === 'storage/copies') { const copies = answers[path] as { keep: object; always: object | null; removed: unknown[]; freedBytes: number }, { removed, freedBytes } = copies; Object.assign(copies, body.folders ? { removed: [], freedBytes: 0 } : { always: body.always ? copies.keep : null }); return { ...copies, removed: body.folders ? removed : [], freedBytes, failed: [] }; }
    if (path === 'storage/cleanup') {
      // The older the limit, the less there is.
      const share = 30 / Number(body.olderThanDays), all = { steps: [41_200, 380_000_000], screenshots: [900, 2_400_000_000], recordings: [0, 0], tasks: [2100, 8_600_000], runs: [9400, 88_000_000], conversations: [37, 4_100_000] };
      const parts = Object.entries(all).filter(([kind]) => (body.kinds as string[]).includes(kind === 'screenshots' ? 'steps' : kind)).map(([kind, [count, bytes]]) => ({ kind, count: Math.round(count * share), bytes: Math.round(bytes * share) }));
      return { ok: true, dryRun: body.dryRun === true, parts, freedBytes: body.dryRun ? 0 : parts.reduce((sum, { bytes }) => sum + bytes, 0) };
    }
    if (path === 'notifications' && body.action === 'events') return Object.assign(answers[path] as object, { events: body.events });
    return undefined;
  };
  return { answers, save };
}
