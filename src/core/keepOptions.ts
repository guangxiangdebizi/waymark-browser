import { numberSettings } from './numberSettings.js';

/** Settings of the assistant in the console (`assistant` in a configuration or settings file). */
export interface AssistantOptions {
  /** After how many days without a word a conversation is removed. 0, the default, keeps all. */
  keepDays?: number;
}

/** For how many days what was done is kept: `audit` in a configuration or settings file, as far as the console sets it. */
export const AUDIT_SETTINGS = numberSettings<{ retentionDays: number; screenshotRetentionDays: number }>('audit', { retentionDays: 0, screenshotRetentionDays: 14 }, { retentionDays: 0, screenshotRetentionDays: 0 });
export const ASSISTANT_SETTINGS = numberSettings<Required<AssistantOptions>>('assistant', { keepDays: 0 }, { keepDays: 0 });
