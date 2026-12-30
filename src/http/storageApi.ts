import type { Express } from 'express';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { keepWithinDays } from '../audit/retention.js';
import { ASSISTANT_SETTINGS, AUDIT_SETTINGS } from '../core/keepOptions.js';
import { eachInTurn, inventory } from '../core/files.js';
import { OnceADay } from '../core/onceADay.js';
import type { AppConfig } from '../types.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { spaceOf } from '../tasks/space.js';
import { attachUpdateCopies, commandLine } from './updateCopies.js';

const DAY_MS = 86_400_000;
/** The kinds of history that can go by age. A step takes its page snapshot and its picture along: one without the others says nothing. */
const KINDS = ['steps', 'recordings', 'tasks', 'runs', 'conversations'] as const;
type Kind = typeof KINDS[number];
/** Whoever names none means what this removed before there was a choice. */
const USUAL: readonly Kind[] = ['steps', 'recordings', 'tasks'];
interface Part { count: number; bytes: number }
type Named = { kind: Kind | 'screenshots' } & Part;

interface Services {
  config: AppConfig;
  runtime: BrowserRuntime;
  tasks: Pick<TaskStore, 'old' | 'prune'>;
  /** Undefined where the schedules could not be opened. */
  runs?: { clearRuns(before: number, options: { preview: boolean }): Promise<{ runs: number; bytes: number }> };
  conversations: { tidy(): Promise<unknown>; clear(before: number, preview: boolean): Promise<Part> };
}

const kindsOf = (raw: unknown): readonly Kind[] | undefined => raw === undefined ? USUAL : Array.isArray(raw) && raw.every(kind => (KINDS as readonly unknown[]).includes(kind)) ? raw as Kind[] : undefined;

/**
 * What the history takes on this computer, and removing what is older than a number of days (#482): `dryRun` says what would go
 * and how much that is, for each kind. The limits that a person has set apply at each start and then once a day.
 */
export function attachStorageApi(app: Express, services: Services): { close(): void } {
  const { config, runtime, conversations } = services;
  const space = spaceOf(runtime, config);
  app.get('/api/storage', (_req, res) => { const { found, ...count } = space.ask(); res.json({ ...found, ...count }); });
  app.post('/api/storage/cleanup', async (req, res) => {
    const days = req.body?.olderThanDays ?? req.body?.days ?? runtime.taskSettings.historyDays, kinds = kindsOf(req.body?.kinds);
    if (!Number.isInteger(days) || days < 0 || days > 3650) { res.status(400).json({ error: 'days must be an integer from 0 to 3650' }); return; }
    if (!kinds) { res.status(400).json({ error: `kinds is a list of ${KINDS.join(', ')}` }); return; }
    const dryRun = req.body?.dryRun === true;
    if (!days) { res.json({ ok: true, dryRun, audit: null, parts: [], recordingsRemoved: 0, freedBytes: 0 }); return; }
    const { audit, parts } = await clear(services, days, new Set(kinds), dryRun), count = (kind: Named['kind']) => parts.find(part => part.kind === kind)?.count ?? 0;
    // The numbers on the page are from before; the next question brings new ones.
    if (!dryRun) void space.now().catch(() => undefined);
    res.json({ ok: true, dryRun, audit, parts, recordingsRemoved: count('recordings'), tasksRemoved: dryRun ? 0 : count('tasks'), freedBytes: dryRun ? 0 : parts.reduce((sum, { bytes }) => sum + bytes, 0) });
  });
  attachUpdateCopies(app, runtime.audit, commandLine(config.challenge.pythonCommand));
  const daily = [
    new OnceADay(() => AUDIT_SETTINGS.of(config.audit), () => keepWithinDays(runtime.audit, config)).start(),
    new OnceADay(() => ASSISTANT_SETTINGS.of(config.assistant), () => conversations.tidy()).start()
  ];
  return { close: () => { for (const one of daily) one.stop(); } };
}

async function clear({ runtime, tasks, runs, conversations }: Services, days: number, kinds: ReadonlySet<Kind>, dryRun: boolean) {
  const before = Date.now() - days * DAY_MS, cutoff = new Date(before).toISOString(), parts: Named[] = [];
  const add = (kind: Named['kind'], { count, bytes }: Part) => { parts.push({ kind, count, bytes }); };
  const audit = kinds.has('steps') ? await runtime.audit.prune(days, dryRun) : null;
  if (audit) { add('steps', { count: audit.removed, bytes: audit.removedBytes.steps }); add('screenshots', { count: audit.screenshotsRemoved, bytes: audit.removedBytes.screenshots }); }
  if (kinds.has('recordings')) {
    const expired = (await inventory(join(runtime.audit.root, 'recordings'))).filter(file => file.modifiedAt < before);
    if (!dryRun) await eachInTurn(expired, file => unlink(file.path).catch(() => undefined));
    add('recordings', { count: expired.length, bytes: expired.reduce((sum, { bytes }) => sum + bytes, 0) });
  }
  if (kinds.has('tasks')) {
    const withTabs = new Set([...runtime.tabOwnership.values()].flatMap(tab => tab.taskId ? [tab.taskId] : []));
    add('tasks', await tasks.old(cutoff, withTabs));
    if (!dryRun) await tasks.prune(cutoff, withTabs);
  }
  if (kinds.has('runs') && runs) { const { runs: count, bytes } = await runs.clearRuns(before, { preview: dryRun }); add('runs', { count, bytes }); }
  if (kinds.has('conversations')) add('conversations', await conversations.clear(before, dryRun));
  return { audit, parts };
}
