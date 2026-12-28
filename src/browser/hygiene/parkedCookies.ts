import type { BrowserContext } from 'playwright-core';

type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
type Jar = Pick<BrowserContext, 'cookies' | 'addCookies'>;

const SNAPSHOT_TIMEOUT_MS = 3000;
const LOOK_EVERY_MS = 10_000;
/** Per configuration and profile: the cookies its browser held when it was parked, in memory only. */
const saved = new WeakMap<object, Map<string, { cookies: Cookies; from?: WeakRef<Jar> }>>();
const restoring = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * A browser forgets its session cookies when it closes, and cookies set in its last seconds may not be on disk yet.
 * Parking a profile must not sign it out, so they are read before the browser closes (#100).
 */
export async function readCookies(context: Jar): Promise<Cookies> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The browser did not return its cookies in time')), SNAPSHOT_TIMEOUT_MS); });
  try { return await Promise.race([context.cookies(), timeout]); }
  finally { clearTimeout(timer); }
}

/** By browser: what it held when it was last looked at, and who keeps a copy of that on the disk (engineCookies.ts). */
const seen = new WeakMap<object, Cookies>();
const copies = new WeakMap<object, (cookies: Cookies, sure: boolean) => void>();
/** `sure`: that nothing is held is a person who signed out everywhere. */
export function copyCookies(context: object, write: (cookies: Cookies, sure: boolean) => void): void { copies.set(context, write); }

/** What the browser held a moment ago, while a tab was open. */
export function noteCookies(context: object, cookies: Cookies, sure = false): void {
  seen.set(context, cookies);
  copies.get(context)?.(cookies, sure);
}

/** The last answer before the session ends. There is no later look to compare nothing with, so it is asked for at once a second time. */
export async function lastCookies(context: Jar): Promise<Cookies> {
  const cookies = await readCookies(context);
  return cookies.length ? cookies : await readCookies(context);
}

/** Without a tab the session may be over and its cookies gone, which is not what the person had. */
export async function lookNow(context: Jar & Pick<BrowserContext, 'pages'>, last = false): Promise<void> {
  const inUse = () => context.pages().some(page => !page.isClosed());
  if (!inUse()) return;
  const cookies = await (last ? lastCookies : readCookies)(context);
  if (inUse()) noteCookies(context, cookies, last);
}

/**
 * Looks at the cookies of a running browser every few seconds. One that crashes or hangs cannot be asked any more, and it
 * takes along every sign-in that a site keeps only for the session, and what it had not written: up to half a minute, or
 * all of it where Windows cannot encrypt cookies (#143). Returns the way to stop.
 */
export function lookAtCookies(context: Jar & Pick<BrowserContext, 'pages'>, everyMs = LOOK_EVERY_MS): () => void {
  const timer = setInterval(() => void lookNow(context).catch(() => undefined), everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** This browser ended without being asked: the next one of the profile gets what it held. What was read at the last tab is newer. */
export function keepLastLook(owner: object, profile: string, context: object): void {
  const cookies = seen.get(context);
  if (cookies && !saved.get(owner)?.has(profile)) keepCookies(owner, profile, cookies);
}

/** `from`: the browser they were read from, for one that may run on (`sessionWentOn`). */
export function keepCookies(owner: object, profile: string, cookies: Cookies, from?: Jar): void {
  if (!cookies.length) return;
  const all = saved.get(owner) ?? new Map<string, { cookies: Cookies; from?: WeakRef<Jar> }>();
  saved.set(owner, all);
  all.set(profile, { cookies, ...(from ? { from: new WeakRef(from) } : {}) });
}

export function forgetCookies(owner: object, profile: string): void { saved.get(owner)?.delete(profile); }

/**
 * Chrome's process can outlive its last window and still end the session: every session cookie is gone, the others are not.
 * While one of them is left the session goes on, and what is missing was deleted on purpose.
 */
async function sessionWentOn(kept: Cookies, context: Jar): Promise<boolean> {
  const id = (cookie: Cookies[number]) => `${cookie.name}|${cookie.domain}|${cookie.path}`;
  const session = kept.filter(cookie => cookie.expires === -1).map(id);
  if (!session.length) return true;
  const now = new Set((await readCookies(context).catch(() => [])).map(id));
  return session.some(cookie => now.has(cookie));
}

/** Give a reopened browser its cookies back, once. Callers that arrive meanwhile wait, so no page loads signed out. */
export async function restoreCookies(owner: object, profile: string, context: Jar): Promise<void> {
  const running = restoring.get(owner) ?? new Map<string, Promise<void>>();
  restoring.set(owner, running);
  const kept = saved.get(owner)?.get(profile);
  if (kept) {
    saved.get(owner)!.delete(profile);
    const work = (async () => {
      if (kept.from?.deref() === context && await sessionWentOn(kept.cookies, context)) return;
      const now = Date.now() / 1000;
      const fresh = kept.cookies.filter(cookie => cookie.expires === -1 || cookie.expires > now);
      seen.set(context, fresh);
      // One cookie the browser refuses must not cost the others.
      await context.addCookies(fresh).catch(() => Promise.all(fresh.map(cookie => context.addCookies([cookie]).catch(() => undefined))));
    })().finally(() => running.delete(profile));
    running.set(profile, work);
  }
  await running.get(profile);
}
