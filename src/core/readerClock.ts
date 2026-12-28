/** A reader's wall clock, independent of the browser profile and of process.env.TZ. */
export const systemTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function checkedZone(value: unknown): string {
  if (value === '' || value === undefined) return '';
  if (typeof value === 'string' && /^[A-Za-z]/.test(value)) {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return value; } catch { /* invalid IANA name */ }
  }
  throw new Error('uiTimezone must be an IANA time zone such as Asia/Shanghai, or empty for system time');
}

export const readerZone = ({ uiTimezone }: { uiTimezone?: string }) => uiTimezone || systemTimezone();
export const readerSettings = ({ uiTimezone }: { uiTimezone?: string }) => ({ uiTimezone: uiTimezone ?? '', systemTimezone: systemTimezone() });
