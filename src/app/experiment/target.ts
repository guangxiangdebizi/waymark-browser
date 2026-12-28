import { isSignInOrPayment } from '../../audit/netlog/redact.js';
import { loopbackPort } from '../../core/auth/loopbackGuard.js';
import { hostMatches } from '../../profiles.js';

/** An address of someone else, opened once per run and only looked at: nothing is typed or clicked there. */
export interface Target { url: string; allow?: string[] }
/** Runs against somebody else's site in one experiment. */
const OTHERS_MAX = 60;

/**
 * Whether these runs may go to an address. This computer's own always; another site only when the matrix names it as
 * allowed, and a sign-in or payment address never more than once. A site that is asked again and again learns about the
 * experiment and not about the browser, and the account pays for it.
 */
export function checkTarget({ url, allow = [] }: Target, runs: number): void {
  if (loopbackPort(url) !== undefined) return;
  const { hostname } = new URL(url);
  if (!allow.some(pattern => hostMatches(pattern, hostname))) throw new Error(`${hostname} is not this computer. Name it in target.allow of the matrix if it is yours or agreed to this. Nothing was run.`);
  if (isSignInOrPayment(url) && runs > 1) throw new Error(`${url} looks like a sign-in or payment address, and this would open it ${runs} times. Such addresses are opened once: find the factor on the test site first, then confirm it by hand. Nothing was run.`);
  if (runs > OTHERS_MAX) throw new Error(`${runs} runs against ${hostname} are too many; at most ${OTHERS_MAX}. Nothing was run.`);
}
