import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The clock on the wall of whoever reads, independent of the browser profile and of process.env.TZ. Waymark has no
 * accounts of people, but each of them has a browser: the zone somebody chose, and the one the browser is in, come with
 * each of its requests, and count for what that request shows and makes. What Waymark writes when nobody asks, such as
 * a message or the words of a run by the clock, goes by the zone of the settings (`uiTimezone`).
 */
export const systemTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function checkedZone(value: unknown, name = 'uiTimezone'): string {
  if (value === '' || value === undefined) return '';
  if (typeof value === 'string' && /^[A-Za-z]/.test(value)) {
    try { new Intl.DateTimeFormat('en', { timeZone: value }); return value; } catch { /* invalid IANA name */ }
  }
  throw new Error(`${name} must be an IANA time zone such as Asia/Shanghai, or empty for ${name === 'uiTimezone' ? 'system time' : 'no choice'}`);
}

/** The cookies of a browser. They have no port, so somebody with several Waymarks on one computer chooses once. The page writes the second one itself (src/app/shell/i18n.cjs). */
export const CHOSEN_ZONE = 'waymark-zone', HERE_ZONE = 'waymark-here';

export class PersonClock {
  /** The request is answered. What it set off goes on as Waymark's own work. */
  over = false;
  private read?: { chosen?: string; here?: string };
  constructor(private readonly cookies: string) {}
  private get zones() {
    const of = (name: string) => { const [, value] = new RegExp(`(?:^|;)\\s*${name}=([^;]*)`).exec(this.cookies) ?? []; try { return checkedZone(value) || undefined; } catch { return undefined; } };
    return this.read ??= { chosen: of(CHOSEN_ZONE), here: of(HERE_ZONE) };
  }
  get chosen(): string | undefined { return this.zones.chosen; }
  get here(): string | undefined { return this.zones.here; }
  choose(zone: string): void { this.read = { ...this.zones, chosen: zone || undefined }; }
  again(): PersonClock { return new PersonClock(this.cookies); }
}

const asking = new AsyncLocalStorage<PersonClock>();
export const onClockOf = <T>(clock: PersonClock, work: () => T): T => asking.run(clock, work);
/** Of the request this work began with, also when that one is answered. */
export const personClock = (): PersonClock | undefined => asking.getStore();
/** For a later part of what a request began, such as a step of an answer to somebody, until that part is done. */
export async function onSameClock<T>(clock: PersonClock | undefined, work: () => Promise<T>): Promise<T> {
  const mine = clock?.again() ?? new PersonClock('');
  try { return await onClockOf(mine, work); } finally { mine.over = true; }
}
const current = () => { const clock = asking.getStore(); return clock?.over ? undefined : clock; };

type Zoned = { uiTimezone?: string };
export const readerZone = ({ uiTimezone }: Zoned): string => { const person = current(); return person?.chosen || uiTimezone || person?.here || systemTimezone(); };
/** What a page is told. It knows itself where its browser is, so nothing where nobody has chosen. */
export const pageZone = ({ uiTimezone }: Zoned): string => current()?.chosen || uiTimezone || '';
export const readerSettings = ({ uiTimezone }: Zoned) => ({ uiTimezone: uiTimezone ?? '', systemTimezone: systemTimezone(), readerTimezone: current()?.chosen ?? '' });
