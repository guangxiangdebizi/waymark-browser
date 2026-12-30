import type { RequestHandler, Response } from 'express';
import { CHOSEN_ZONE, onClockOf, PersonClock, personClock } from '../core/readerClock.js';

/** While a request of a browser is being answered, times are on the clock of whoever sits before it. After the body is read, whose parser would lose it. */
export const onTheirClock: RequestHandler = (req, res, next) => {
  const clock = new PersonClock(req.headers.cookie ?? '');
  res.once('close', () => { clock.over = true; });
  onClockOf(clock, () => next());
};

/** A browser keeps a cookie for 400 days at most. */
const COOKIE_AGE_S = 400 * 86_400;
/** The zone somebody chose for what they see in this browser; '' takes the choice back. It is no secret, and the first page needs it too when a link elsewhere led to it. */
export function chooseZone(res: Response, zone: string): void {
  res.append('Set-Cookie', `${CHOSEN_ZONE}=${zone}; Path=/; Max-Age=${zone ? COOKIE_AGE_S : 0}; HttpOnly; SameSite=Lax`);
  personClock()?.choose(zone);
}
