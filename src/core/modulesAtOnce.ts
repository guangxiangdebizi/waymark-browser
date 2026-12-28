import type { AppConfig } from './options.js';
import { followFiles } from './liveSettings.js';
import { fromRoot } from './paths.js';

/** How many workflow modules of schedules run side by side when nobody has set a number (#218, decided by the owner). */
export const MODULES_AT_ONCE = 3;

/** What is wrong with a number for ecosystem.modulesAtOnce. There is no highest one: the free memory is what limits (moduleLane.ts). */
export const modulesAtOnceProblem = (value: unknown): string | undefined => Number.isSafeInteger(value) && (value as number) >= 1 ? undefined
  : `ecosystem.modulesAtOnce is ${JSON.stringify(value)}, and it must be a whole number from 1 up`;

export function modulesAtOnceOf(config: Pick<AppConfig, 'ecosystem'>): number {
  const value = config.ecosystem?.modulesAtOnce;
  return value === undefined || modulesAtOnceProblem(value) ? MODULES_AT_ONCE : value;
}

/**
 * The number as it is now: what the console set, or what somebody has written into the settings file since the start. A
 * value that cannot be is named and left out.
 */
export function followModulesAtOnce(config: Pick<AppConfig, 'ecosystem' | 'settingsFile'>): () => number {
  const look = followFiles(() => config.settingsFile ? [fromRoot(config.settingsFile)] : [], ([raw]) => {
    const value: unknown = raw?.ecosystem?.modulesAtOnce, problem = value === undefined ? undefined : modulesAtOnceProblem(value);
    if (problem) console.warn(`Waymark config warning: ${problem}. ${modulesAtOnceOf(config)} stays in force.`);
    else if (value !== undefined) config.ecosystem = { ...config.ecosystem, modulesAtOnce: value as number };
  });
  return () => { look(); return modulesAtOnceOf(config); };
}
