import { numberSettings } from './numberSettings.js';

/** Settings of the scheduler (`schedules` in a configuration or settings file). */
export interface ScheduleOptions {
  /** Pages, rounds and recipes of schedules that are at work side by side. Workflow modules have ecosystem.modulesAtOnce, and strategies collecting.atOnce. */
  pagesAtOnce?: number;
  /** For how many days the files of runs are kept: large results and what modules wrote. 0, the default, keeps all. */
  resultRetentionDays?: number;
}

/** Each opens a tab of its own, so two of them leave a small computer room for whoever works at it. */
export const PAGES_AT_ONCE = 2;
export const SCHEDULE_SETTINGS = numberSettings<Required<ScheduleOptions>>('schedules', { pagesAtOnce: PAGES_AT_ONCE, resultRetentionDays: 0 }, { pagesAtOnce: 1, resultRetentionDays: 0 });
/** The settings in force, as they are now. */
export const scheduleSettings = (config: { schedules?: ScheduleOptions }): Required<ScheduleOptions> => SCHEDULE_SETTINGS.of(config.schedules);
