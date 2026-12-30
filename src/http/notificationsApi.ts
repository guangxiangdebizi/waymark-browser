import type { Express, Response } from 'express';
import { z } from 'zod';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { Notifier } from '../capabilities/notifier.js';
import { formatOf, WEBHOOK_FORMATS, webhookFormat } from '../capabilities/webhookFormats.js';
import { CHANNEL_LIMIT, channelProblem, DEFAULT_NOTIFY_EVENTS, NOTIFY_EVENTS, notificationSettings, type NotificationOptions } from '../core/notifications.js';
import type { ServerHooks } from '../core/ports.js';
import { readerZone } from '../core/readerClock.js';
import { secretsOf } from '../core/secrets/instance.js';
import { revealSettings, saveSettings } from '../core/secrets/settingsSecrets.js';
import { readSettingsFile } from '../core/settingsFile.js';
import { settingsWriteTarget } from '../core/settingsProvenance.js';
import { attachDowntime } from './downtimeApi.js';
import { errorPayload, usage, WaymarkError } from '../errors.js';
import { createTranslator } from '../i18n.js';
import type { Scheduler } from '../schedules/scheduler.js';
import type { HumanHelp } from '../tasks/HumanHelp.js';
import { Notifications } from '../tasks/Notifications.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import type { AppConfig } from '../types.js';

const short = z.string().trim().max(40);
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), url: z.string().trim().min(1).max(2048), name: short.optional(), type: short.optional(), secret: z.string().trim().max(512).optional(), allowPrivateHosts: z.boolean().optional() }),
  z.strictObject({ action: z.literal('remove'), name: z.string().max(80) }),
  z.strictObject({ action: z.literal('events'), events: z.array(z.enum(NOTIFY_EVENTS)) })
]);

/** Writes `notifications` to the settings file, sealed like a proxy password. The file is read first, so what somebody edited there meanwhile is kept. */
function change(config: AppConfig, edit: (current: NotificationOptions) => NotificationOptions): void {
  const file = settingsWriteTarget(config), secrets = secretsOf(config);
  const data = revealSettings(() => secrets, readSettingsFile(file), file);
  const next = edit(data.notifications === undefined ? config.notifications ?? {} : notificationSettings(data.notifications));
  saveSettings(secrets, file, { ...data, notifications: next });
  config.notifications = next;
}

export interface NotificationParts { config: AppConfig; runtime: BrowserRuntime; tasks: TaskStore; help: HumanHelp; hooks: ServerHooks; schedules?: Pick<Scheduler, 'store'> }

/** Connects what happens in Waymark with the channels, and gives the settings page its routes. */
export function attachNotifications(app: Express, { config, runtime, tasks, help, hooks, schedules }: NotificationParts): { /** Before the schedules start: from then on what was due is no longer. */ resumed(): void; close(): void } {
  const notifications = new Notifications({
    options: () => config.notifications, notifier: () => runtime.slotProvider<Notifier>('notifier'), audit: runtime.audit, base: `http://${config.server.host}:${config.server.port}`,
    t: () => createTranslator(config.uiLanguage).t, reader: () => { const { t, locale } = createTranslator(config.uiLanguage); return { t, locale, zone: readerZone(config) }; }, taskOf: id => tasks.get(id), siteOf: page => runtime.pageLocation(page).origin
  });
  const changed = notifications.onHelp.bind(notifications);
  help.on('change', changed);
  const completed = notifications.onRun.bind(notifications);
  if (schedules?.store) schedules.store.onComplete = completed;
  const before = runtime.audit.onRecord;
  const record: NonNullable<typeof runtime.audit.onRecord> = event => { before?.(event); notifications.onLedger(event); };
  runtime.audit.onRecord = record;

  // The address of a channel is a credential, so only its server is shown.
  const status = () => ({
    channels: (config.notifications?.channels ?? []).map(channel => ({ name: channel.name, type: formatOf(channel).id, label: formatOf(channel).label, server: new URL(channel.url).host, signed: Boolean(channel.secret), ...(channel.allowPrivateHosts ? { allowPrivateHosts: true } : {}), last: notifications.lastOutcome(channel.name) })),
    events: config.notifications?.events ?? DEFAULT_NOTIFY_EVENTS, allEvents: NOTIFY_EVENTS, limit: CHANNEL_LIMIT,
    types: WEBHOOK_FORMATS.map(({ id, label, hosts, signs }) => ({ id, label, hosts, signs }))
  });
  const answer = async (res: Response, work: () => unknown) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await work()); }
    catch (error) {
      const known = error instanceof WaymarkError || error instanceof z.ZodError;
      res.status(known ? 400 : 500).json(error instanceof z.ZodError ? { error: `Invalid field: ${error.issues[0]?.path.join('.') || 'action'}.`, code: 'USAGE' } : known ? errorPayload(error) : { error: 'The settings could not be saved. Nothing was changed.' });
    }
  };
  app.get('/api/notifications', (_req, res) => answer(res, status));
  app.post('/api/notifications', (req, res) => answer(res, () => {
    const asked = request.parse(req.body);
    if (asked.action === 'events') change(config, current => ({ ...current, events: asked.events }));
    else if (asked.action === 'remove') {
      if (!config.notifications?.channels?.some(({ name }) => name === asked.name)) throw usage(`There is no channel "${asked.name}".`);
      change(config, current => ({ ...current, channels: current.channels?.filter(({ name }) => name !== asked.name) }));
    } else {
      const { action: _action, ...channel } = asked, problem = channelProblem(channel);
      if (problem) throw usage(`${problem} Nothing was saved.`);
      if (channel.type && !webhookFormat(channel.type)) throw usage(`type is one of ${WEBHOOK_FORMATS.map(({ id }) => id).join(', ')}, or left out. Nothing was saved.`);
      if (config.notifications?.channels?.some(({ url }) => url === channel.url)) throw usage('This address is there already. Nothing was changed.');
      if ((config.notifications?.channels?.length ?? 0) >= CHANNEL_LIMIT) throw usage(`There are ${CHANNEL_LIMIT} channels, and no more are used. Remove one first.`);
      change(config, current => notificationSettings({ ...current, channels: [...current.channels ?? [], { ...channel, name: channel.name || formatOf(channel).label }] }));
    }
    runtime.audit.record({ action: 'settings.notifications', status: 'info', detail: { change: asked.action, channels: config.notifications?.channels?.length ?? 0 } });
    return status();
  }));
  // Shows what a person would see: the toast of this computer, and one message in each channel (or in the one named).
  app.post('/api/notifications/test', (req, res) => answer(res, async () => {
    const channel: unknown = req.body?.channel;
    if (channel !== undefined && !config.notifications?.channels?.some(({ name }) => name === channel)) throw usage(`There is no channel ${JSON.stringify(channel).slice(0, 80)}. Nothing was sent.`);
    const desktop = channel === undefined && (hooks.notification?.('Waymark', 'Test notification', hooks.focusWindow) ?? false);
    const channels = await notifications.test(channel as string | undefined);
    return { ok: desktop || channels.some(({ ok }) => ok), desktop, channels };
  }));
  const downtime = attachDowntime(app, { config, runtime, hooks, store: schedules?.store, told: gap => notifications.onResumed(gap) });
  // A Waymark that `waymark run` started for one job says nothing about the one that is meant to stay.
  return { resumed() { if (!process.env.WAYMARK_RUN_ID) downtime.begin(); }, close() {
    downtime.close();
    help.off('change', changed);
    if (schedules?.store.onComplete === completed) schedules.store.onComplete = undefined;
    if (runtime.audit.onRecord === record) runtime.audit.onRecord = before;
    notifications.close();
  } };
}
