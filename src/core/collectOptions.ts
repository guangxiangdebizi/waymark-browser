import { numberSettings } from './numberSettings.js';

/** Settings of the ready-made strategies (`collecting` in a configuration or settings file, #330). */
export interface CollectOptions {
  /** Browsers that read at the same time, for all strategies together, and so many schedules of strategies at most. Fewer browsers while the computer is short of memory. */
  atOnce?: number;
  /** So many different exits are tried for one page before it is said that it cannot be read. */
  tries?: number;
  /** For how many days the answers of the sites are kept as they came. 0, the default, keeps all. The readings are never deleted. */
  keepRawDays?: number;
}

/** The profiles that Waymark makes to collect with: `collect-1`, `collect-2` and so on. */
export const VISITOR_PREFIX = 'collect-';
export const isVisitorName = (name: string): boolean => /^collect-\d+$/.test(name);

/**
 * Three at once is what a computer with 8 GB has room for beside the person's own work. Of public exits about every second
 * one is refused, so that eight fail in a row once in 256 times.
 */
export const COLLECT_SETTINGS = numberSettings<Required<CollectOptions>>('collecting', { atOnce: 3, tries: 8, keepRawDays: 0 }, { atOnce: 1, tries: 1, keepRawDays: 0 });
/** The settings in force, as they are now. */
export const collectSettings = (config: { collecting?: CollectOptions }): Required<CollectOptions> => COLLECT_SETTINGS.of(config.collecting);
