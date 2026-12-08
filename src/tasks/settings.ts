export const taskDefaults = {
  notifyWhenStuck: true, tidyOnFinish: true, tidyOnIdle: true, showWorking: true, lockInputWhileWorking: true, forbidCrossTask: false,
  historyDays: 30, idleEndMinutes: 15, theme: 'system' as 'system' | 'light' | 'dark'
};
export type TaskSettings = typeof taskDefaults;

export function taskSettings(input?: Record<string, unknown>, defaults = taskDefaults, strict = false): TaskSettings {
  const next = { ...defaults };
  for (const key of ['notifyWhenStuck', 'tidyOnFinish', 'tidyOnIdle', 'showWorking', 'lockInputWhileWorking', 'forbidCrossTask'] as const) {
    if (typeof input?.[key] === 'boolean') next[key] = input[key];
    else if (strict && input?.[key] !== undefined) throw new Error(`${key} must be boolean`);
  }
  if (typeof input?.closeTabsOnEnd === 'boolean') next.tidyOnFinish = input.closeTabsOnEnd;
  else if (strict && input?.closeTabsOnEnd !== undefined) throw new Error('closeTabsOnEnd must be boolean');
  if (typeof input?.idleEndMinutes === 'number' && Number.isFinite(input.idleEndMinutes) && input.idleEndMinutes >= 0 && input.idleEndMinutes <= 1440) next.idleEndMinutes = input.idleEndMinutes;
  else if (strict && input?.idleEndMinutes !== undefined) throw new Error('idleEndMinutes must be a number from 0 to 1440');
  if (typeof input?.historyDays === 'number' && Number.isInteger(input.historyDays) && input.historyDays >= 0 && input.historyDays <= 3650) next.historyDays = input.historyDays;
  else if (strict && input?.historyDays !== undefined) throw new Error('historyDays must be an integer from 0 to 3650');
  if (input?.theme === 'system' || input?.theme === 'light' || input?.theme === 'dark') next.theme = input.theme;
  else if (strict && input?.theme !== undefined) throw new Error('theme must be system, light, or dark');
  return next;
}
