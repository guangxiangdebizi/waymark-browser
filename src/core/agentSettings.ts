import { languageCodes } from '../i18n.js';

/** A setting by the name GET /api/settings has for it; `schedules.pagesAtOnce` is the one inside `schedules`. */
export interface AgentSetting { about: string; takes: string }

/**
 * What an AI may set when somebody asks it to: comfort and pace, each of which can be taken back (#423). Whatever limits
 * an AI, shows a person what it does, signs in, is seen by sites or deletes something stays with the person (below).
 */
export const AGENT_SETTINGS: Readonly<Record<string, AgentSetting>> = {
  uiLanguage: { about: 'language of the window and the console', takes: languageCodes.join(' | ') },
  uiTimezone: { about: 'time zone of what Waymark writes itself, such as messages, and of every person who has not chosen another in their own browser; "" goes by the computer', takes: 'a name such as Asia/Shanghai' },
  theme: { about: 'colours of the window and the console', takes: 'light | dark | system' },
  tidyOnFinish: { about: 'close the tabs a task opened when it ends', takes: 'true | false' },
  tidyOnIdle: { about: 'close the untouched tabs of a task that has gone quiet', takes: 'true | false' },
  idleEndMinutes: { about: 'after so long without a call a task counts as quiet; 0 is never', takes: 'minutes' },
  suspendIdleTabsMinutes: { about: 'an AI\'s background tab gives its memory back after so long; 0 is never', takes: 'minutes' },
  modulesAtOnce: { about: 'scripts and workflow modules of schedules that run side by side', takes: 'a number from 1' },
  'schedules.pagesAtOnce': { about: 'schedules that read pages side by side', takes: 'a number from 1' },
  'collecting.atOnce': { about: 'browsers that collect side by side', takes: 'a number from 1' },
  'collecting.tries': { about: 'exits that are tried for one page before it counts as unreadable', takes: 'a number from 1' }
};

export interface PersonSetting { names: readonly string[]; about: string; why: string; /** Where it stands in the console. */ page: string }
const setting = (id: string) => `#/settings?setting=${id}`;
const LIMITS = 'an AI does not set its own limits', SEEN = 'it decides what a person sees of an AI', GONE = 'what is deleted does not come back', SITES = 'sites see it, and accounts hang on it';

export const PERSON_SETTINGS: readonly PersonSetting[] = [
  { names: ['newProfileMode'], about: 'the browser mode for new accounts', why: 'a person chooses which local program opens new accounts', page: setting('browser-mode') },
  { names: ['readerTimezone'], about: 'the clock of one person, kept in their browser', why: SEEN, page: setting('reader-timezone') },
  { names: ['schedules.finishedDays'], about: 'when a completed one-time schedule moves to the trash', why: SEEN, page: setting('finished-days') },
  { names: ['safety', 'mode'], about: 'what happens before a dangerous act', why: LIMITS, page: setting('safety-mode') },
  { names: ['forbidCrossTask'], about: 'whether an AI may touch tabs of others', why: LIMITS, page: setting('own-tabs-only') },
  { names: ['protectedSites'], about: 'sites on which nothing is pressed while an AI is idle', why: LIMITS, page: setting('protected-sites') },
  { names: ['showWorking', 'lockInputWhileWorking'], about: 'the frame around a page an AI works on', why: SEEN, page: setting('show-working') },
  { names: ['notifyWhenStuck', 'notifications'], about: 'when and where a person is told', why: SEEN, page: setting('notify-when-stuck') },
  { names: ['schedules.healthHistoryRuns'], about: 'how far back to look for unusual results', why: SEEN, page: setting('schedule-health') },
  { names: ['historyDays', 'audit', 'schedules.resultRetentionDays', 'schedules.runDays', 'collecting.keepRawDays', 'assistant'], about: 'how long history, results and answers of sites are kept', why: GONE, page: setting('history-days') },
  { names: ['typingTier', 'typing', 'ambientMouseEnabled', 'agentInactiveMinutes', 'slots', 'clipboardProvider', 'pointerProvider'], about: 'how typing, pointer and clipboard work', why: SITES, page: '#/settings?section=acting' },
  { names: ['persistSessionCookies', 'signIns'], about: 'saved sign-ins', why: 'they open accounts', page: '#/settings?section=signins' },
  { names: ['updates'], about: 'whether and where a newer version is asked for', why: 'an AI does not choose where programs come from', page: setting('new-version') },
  { names: ['access', 'tokens'], about: 'who may use Waymark', why: LIMITS, page: '#/agents' },
  { names: ['sync', 'backup'], about: 'copies on other computers', why: 'they hold every sign-in', page: '#/settings?section=storage' }
];
