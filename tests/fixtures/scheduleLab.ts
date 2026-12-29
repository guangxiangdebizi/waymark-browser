import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { lookInto, notReady } from '../../src/schedules/folderLook.js';
import type { RunModule } from '../../src/schedules/module.js';
import { planSchema, type Plan, type Sample } from '../../src/schedules/plan.js';
import { Scheduler } from '../../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../../src/schedules/service.js';
import { ScheduleStore } from '../../src/schedules/store.js';
import type { RunTrigger } from '../../src/schedules/trigger.js';
import { removeDir } from './removeDir.js';

export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));
const PAGE: Sample = { title: 'Page', text: 'some text', url: 'https://a.example/x' };

/** A plan that reads a page, or runs the module of a test. Every day at 01:00 UTC unless it says otherwise. */
export const plan = (more: Partial<Plan> = {}): Plan => planSchema.parse({ enabled: true, name: 'plan', time: '01:00', timezone: 'UTC', days: [1, 2, 3, 4, 5, 6, 7], ...(more.module ? {} : { url: PAGE.url }), ...more });

type Work = (trigger: RunTrigger, context: { name: string; signal: AbortSignal; folder: () => string }) => unknown;
/**
 * A scheduler with a clock of its own and modules that are functions here, over a store in a folder of its own.
 * `restart` is a Waymark that ended without a word and begins again on the same store. Folders are looked into without
 * the thread that Waymark has for that, because starting one takes half a second here; `threads` leaves it as it is.
 */
export function scheduleLab(t: TestContext, start: number, works: Record<string, Work> = {}, capture: () => Promise<Sample> = async () => PAGE, { threads = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-when-')), clock = { now: start }, file = join(dir, 'schedules.sqlite');
  const module: RunModule = async (job, _visits, signal, _deadline, folder, trigger) => ({ value: await works[job.module]?.(trigger, { name: job.name, signal, folder }), moduleHash: 'hash' });
  const open = () => {
    const store = new ScheduleStore(file, () => 'exit');
    const scheduler = new Scheduler(store, capture, undefined, () => true, () => clock.now, 60_000, { gapMs: 0, jitter: 0 }, module, { settleMs: 0, freeMb: async () => 1e6, atOnce: () => 9 });
    if (!threads) scheduler.arrivals.eyes = { look: async (...asked) => lookInto(...asked), notReady: async (...asked) => notReady(...asked) };
    return { store, scheduler, service: scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: { ...NO_MODULES, check: async () => undefined }, now: () => clock.now, zone: () => 'UTC' }) };
  };
  const lab = { ...open(), dir, clock,
    async idle() { do await pause(2); while (lab.scheduler.running() || lab.scheduler.folders.looking || lab.scheduler.arrivals.looking); await pause(2); },
    /** Looks at the clock at this time, and waits for what that sets off, with all that comes after it. */
    async at(time: number) { clock.now = time; lab.scheduler.tick(); await lab.idle(); while (lab.store.due(clock.now).length && lab.scheduler.running()) await lab.idle(); },
    last: (id: string) => lab.store.history(id, 1)[0],
    item: async (id: string) => (await lab.service.list()).items.find(item => item.id === id)!,
    restart() { lab.scheduler.arrivals.stop(); lab.store.close(); Object.assign(lab, open()); lab.store.abandon(clock.now); }
  };
  t.after(async () => { await lab.scheduler.stop(); removeDir(dir); });
  return lab;
}
