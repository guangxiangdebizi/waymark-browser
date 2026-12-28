import { AsyncLocalStorage } from 'node:async_hooks';
import { WaymarkError } from '../../errors.js';
import { authorize, isRestricted, seesProfile, type AccessNeed, type Principal } from './policy.js';

/**
 * The principal of the call being served, for the checks where profiles, tabs and schedules are resolved (#112). It is
 * separate from the audit actor on purpose: a route that records its work as the person's (`runAs(LOCAL_UI_ACTOR, …)`)
 * still runs with the rights of whoever sent the request.
 *
 * Without a principal the work is Waymark's own (startup, schedules, hygiene) and is not limited.
 */
export interface AccessContext { principal: Principal; denied?: WaymarkError }

const store = new AsyncLocalStorage<AccessContext | undefined>();

export const withAccess = <T>(context: AccessContext, work: () => T): T => store.run(context, work);
/** Waymark's own work that a call sets off but does not own, such as the queue a finished schedule hands on. */
export const withoutAccess = <T>(work: () => T): T => store.run(undefined, work);
export const currentAccess = (): AccessContext | undefined => store.getStore();
export const currentPrincipal = (): Principal | undefined => store.getStore()?.principal;

/** The principal of this call when it is limited to some profiles; the usual callers skip every per-profile check. */
export function restrictedPrincipal(): Principal | undefined {
  const principal = currentPrincipal();
  return principal && isRestricted(principal) ? principal : undefined;
}

export function accessDenied(reason: string, need: AccessNeed, data: Record<string, unknown> = {}): WaymarkError {
  const error = new WaymarkError('ACCESS_DENIED', reason, {
    status: 403, ...(need.scope ? { requiredScope: need.scope } : {}), ...(need.profile !== undefined ? { profile: need.profile } : {}), ...data,
    hint: 'The owner of this Waymark can make a token with other rights: waymark tokens create.'
  });
  const context = store.getStore();
  if (context) context.denied = error;
  return error;
}

/** Throws ACCESS_DENIED unless the current call may do this. */
export function assertAccess(need: AccessNeed, data?: Record<string, unknown>): void {
  const principal = currentPrincipal();
  if (!principal) return;
  const verdict = authorize(principal, need);
  if (!verdict.ok) throw accessDenied(verdict.reason, verdict.need, data);
}

export const assertProfileAccess = (profile: string): void => assertAccess({ profile });
/** Whether a ledger entry may be shown: a limited token reads what it did itself, and what happened in its profiles. */
export function recordVisible(record: { profile?: string; actor?: { auth?: { tokenId?: string } } }): boolean {
  const principal = restrictedPrincipal();
  return !principal || (record.actor?.auth?.tokenId !== undefined && record.actor.auth.tokenId === principal.tokenId) || profileVisible(record.profile);
}
/** Whether a list may show something of this profile to the current caller; what has no profile is not shown to a limited one. */
export function profileVisible(profile: string | undefined): boolean {
  const principal = restrictedPrincipal();
  return !principal || (profile !== undefined && seesProfile(principal, profile));
}
