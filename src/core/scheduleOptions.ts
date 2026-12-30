import { numberSettings } from './numberSettings.js';

/** Settings of the scheduler (`schedules` in a configuration or settings file). */
export interface ScheduleOptions {
  /** Pages, rounds and recipes of schedules that are at work side by side. Workflow modules have ecosystem.modulesAtOnce, and strategies collecting.atOnce. */
  pagesAtOnce?: number;
  /** For how many days the files of runs are kept: large results and what modules wrote. 0, the default, keeps all. */
  resultRetentionDays?: number;
  /** For how many days the runs themselves are kept, with all they returned. 0, the default, keeps all; the newest of each schedule stay in any case. */
  runDays?: number;
  /** For how many days a schedule that ran once stays in the list before it goes to the trash. 0 keeps it there. */
  finishedDays?: number;
  /** Number of recent runs used for comparisons. Zero disables inference, never record keeping. */
  healthHistoryRuns?: number;
}

/** Each opens a tab of its own, so two of them leave a small computer room for whoever works at it. */
export const PAGES_AT_ONCE = 2;
/** Long enough to look at what came of it, and to run it again. */
const FINISHED_DAYS = 14;
// More than a year of daily observations, or about three weeks of hourly ones.
export const HEALTH_HISTORY_RUNS = 500;
export const SCHEDULE_SETTINGS = numberSettings<Required<ScheduleOptions>>('schedules', { pagesAtOnce: PAGES_AT_ONCE, resultRetentionDays: 0, runDays: 0, finishedDays: FINISHED_DAYS, healthHistoryRuns: HEALTH_HISTORY_RUNS }, { pagesAtOnce: 1, resultRetentionDays: 0, runDays: 0, finishedDays: 0, healthHistoryRuns: 0 });
/** The settings in force, as they are now. */
export const scheduleSettings = (config: { schedules?: ScheduleOptions }): Required<ScheduleOptions> => SCHEDULE_SETTINGS.of(config.schedules);
