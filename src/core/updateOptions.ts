import { settingsGroup } from './numberSettings.js';

/** Whether and where Waymark asks for the newest version (`updates` in a configuration or settings file). */
export interface UpdateOptions { check?: boolean; feed?: string }
export const isWebAddress = (value: unknown): value is string => typeof value === 'string' && URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);
export const UPDATE_SETTINGS = settingsGroup<Required<UpdateOptions>>('updates', { check: true, feed: 'https://api.github.com/repos/guangxiangdebizi/waymark-browser/releases/latest' }, {
  check: value => typeof value === 'boolean' ? undefined : 'must be true or false', feed: value => isWebAddress(value) ? undefined : 'must be an http or https address'
});
