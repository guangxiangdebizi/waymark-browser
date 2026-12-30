import { z } from 'zod';
import { AGENT_SETTINGS, PERSON_SETTINGS } from '../../core/agentSettings.js';
import { usage, WaymarkError } from '../../errors.js';
import type { InstanceDesk, ToolContext } from './context.js';

type Values = Record<string, unknown>;
/** `schedules.pagesAtOnce` is the one inside `schedules`. */
const valueOf = (all: Values, name: string): unknown => name.split('.').reduce<unknown>((value, part) => (value as Values | undefined)?.[part], all);
const nested = (values: Values): Values => {
  const body: Values = {};
  for (const [name, value] of Object.entries(values)) {
    const [group, inner] = name.split('.');
    if (inner === undefined) body[group] = value; else body[group] = { ...body[group] as Values | undefined, [inner]: value };
  }
  return body;
};

function settingsOf(desk: InstanceDesk) {
  const now = desk.settings.current(), usual = now.defaults as Values;
  return {
    settings: Object.entries(AGENT_SETTINGS).map(([name, { about, takes }]) => ({ name, value: valueOf(now, name), ...(valueOf(usual, name) === undefined ? {} : { usual: valueOf(usual, name) }), about, takes })),
    person: PERSON_SETTINGS.map(({ about, why, page }) => ({ about, why, page })),
    note: 'change takes {"settings": {name: value}}. What stands under person only a person changes, on that page of the console.'
  };
}

function change(desk: InstanceDesk, wanted: Values | undefined, note: (changed: Values) => void) {
  const names = Object.keys(wanted ?? {});
  if (!names.length) throw usage('Say which settings: {"action": "change", "settings": {"tidyOnFinish": true}}. action settings lists them.', { action: 'settings' });
  for (const name of names) {
    if (Object.hasOwn(AGENT_SETTINGS, name)) continue;
    const person = PERSON_SETTINGS.find(item => item.names.some(own => name === own || name.startsWith(own + '.')));
    if (person) throw new WaymarkError('ACTION_DENIED', `Only a person changes ${name}: ${person.why}. Nothing was changed. They find it in the console at ${person.page}.`, { reason: 'PERSONS_SETTING', page: person.page });
    throw usage(`There is no setting ${name} for an AI. Nothing was changed.`, { action: 'settings', settings: Object.keys(AGENT_SETTINGS) });
  }
  const before = desk.settings.current();
  try { desk.settings.change(nested(wanted!)); } catch (error) { throw usage(`${error instanceof Error ? error.message : String(error)} Nothing was changed.`, { action: 'settings' }); }
  const after = desk.settings.current(), changed = Object.fromEntries(names.map(name => [name, { from: valueOf(before, name), to: valueOf(after, name) }]));
  note(changed);
  return { ok: true, changed, undo: { action: 'change', settings: Object.fromEntries(names.map(name => [name, valueOf(before, name) ?? ''])) } };
}

export function registerInstance({ server, runtime, wrap, instance }: ToolContext) {
  const desk = (): InstanceDesk => {
    if (!instance) throw new WaymarkError('UNSUPPORTED', 'This Waymark shows only what it stores and its health.', { reason: 'NO_CONSOLE' });
    return instance;
  };
  server.registerTool('instance', {
    description: 'This Waymark. stored: what it keeps on disk (accounts, cookies, proxies, schedules, skills...), where, how many at countedAt (ask again while counting) and at start, and past upgrades. health: browser, tabs and processes. status: version, work in progress, memory, what a restart would cut off. space: disk use. updates: a newer version, and how automatic updates stand. settings: what you may set, with values. change: {settings: {name: value}} when somebody asks for it; the answer has undo.',
    inputSchema: { action: z.enum(['stored', 'health', 'status', 'space', 'updates', 'settings', 'change']).default('stored'), settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() }
  }, wrap('instance', async ({ action, settings }) => {
    if (action === 'health') return await runtime.health();
    if (action === 'status') return await desk().status();
    if (action === 'space') return desk().space();
    if (action === 'updates') return await desk().updates.look();
    if (action === 'settings') return settingsOf(desk());
    if (action === 'change') return change(desk(), settings, changed => runtime.audit.record({ action: 'settings.change', status: 'info', detail: changed }));
    return runtime.stored();
  }));
}
