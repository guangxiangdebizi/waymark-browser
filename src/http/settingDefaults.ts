import { DEFAULT_AGENT_INACTIVE_MINUTES } from '../core/idleSettings.js';
import { HYGIENE_DEFAULTS } from '../core/hygieneOptions.js';
import { DEFAULT_LOGIN_SETTINGS } from '../core/login/Policy.js';
import { MODULES_AT_ONCE } from '../core/modulesAtOnce.js';
import { DEFAULT_NOTIFY_EVENTS } from '../core/notifications.js';
import { taskDefaults } from '../core/options.js';
import { COLLECT_SETTINGS } from '../core/collectOptions.js';
import { ASSISTANT_SETTINGS, AUDIT_SETTINGS } from '../core/keepOptions.js';
import { SCHEDULE_SETTINGS } from '../core/scheduleOptions.js';
import { UPDATE_SETTINGS } from '../core/updateOptions.js';
import { DEFAULT_SAFETY } from '../core/safetyTypes.js';

/**
 * What a setting is as long as nobody has changed it (#239). GET /api/settings hands this out as `defaults`: the console
 * marks what differs and leads back to it. The interface has its own, one for each preset (core/uiConfig.ts).
 */
export const SETTING_DEFAULTS = {
  ...taskDefaults,
  // As config/default.json ships it.
  ambientMouseEnabled: true,
  protectedSites: [] as string[], agentInactiveMinutes: DEFAULT_AGENT_INACTIVE_MINUTES,
  persistSessionCookies: true, modulesAtOnce: MODULES_AT_ONCE, schedules: SCHEDULE_SETTINGS.defaults, collecting: COLLECT_SETTINGS.defaults, audit: AUDIT_SETTINGS.defaults, assistant: ASSISTANT_SETTINGS.defaults, updates: UPDATE_SETTINGS.defaults, suspendIdleTabsMinutes: Math.round(HYGIENE_DEFAULTS.idleAgentTabTtlMs / 60_000),
  safety: { mode: DEFAULT_SAFETY.mode }, signIns: DEFAULT_LOGIN_SETTINGS, notifyEvents: DEFAULT_NOTIFY_EVENTS
};
