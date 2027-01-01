import { join } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import type { ConcreteEngine } from '../../core/options.js';
import { ENGINE_COOKIES } from '../../core/secrets/artifacts.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { engineStorageKey, isAnonymousProfile, profileDataDir, profileNames } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { noteCookieRestore, restorable, toPlaywright, type CookieRecord, type SessionCookieFile } from '../Cookies.js';
import { copyCookies, lookAtCookies, lookNow } from '../hygiene/parkedCookies.js';
import { writeSnapshot } from '../sessionSnapshot.js';
import { encryptsItsCookies, savedSignIns } from './savedSignIns.js';
import { writeCookies } from './verifyCookies.js';

/**
 * Sign-ins that a browser of its own (Chrome, Edge, Chromium, Firefox, Camoufox) does not keep. Waymark keeps them itself,
 * sealed in the profile's folder, and hands them back before the first page loads:
 *
 * - What a site keeps only for the session, as for the window's own tabs (src/app/sessionCookies.ts), unless the person
 *   turned it off (browser.persistSessionCookies) or there is no key to seal it with (#304).
 * - Every cookie of Chrome, Edge and Chromium where Windows cannot encrypt them (#143): such a browser writes none to the
 *   disk. Windows cannot keep Waymark's key there either: it takes the key file that the person chose with
 *   WAYMARK_KEY_BACKEND=file (docs/secret-store.md). Without that choice nothing is written.
 */
type Jar = Pick<BrowserContext, 'cookies' | 'addCookies'>;
type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>;
type Settings = Pick<AppConfig, 'settingsFile'>;
/** A cookie of a site inside another site's page (CHIPS) belongs to that page's site. Playwright takes both back as it gave them. */
type Kept = CookieRecord & { partitionKey?: string; _crHasCrossSiteAncestor?: boolean };

/** Whether Waymark has a key of its own that does not depend on Windows' data protection. */
export function hasOwnKey(config: Settings): boolean {
  const store = secretsOf(config), { backend } = store.health();
  return (backend ?? process.env.WAYMARK_KEY_BACKEND) === 'file' && store.usable();
}

/** Whether a sign-in for the session is there again after a restart, in a browser that forgets it. */
export function keepsSessions(config: AppConfig, profile: string): boolean {
  return config.browser.persistSessionCookies !== false && !isAnonymousProfile(config, profile) && secretsOf(config).usable();
}

const lasts = (cookie: CookieRecord) => Number(cookie.expires) > 0;
const keyOf = (cookie: Kept) => `${cookie.domain}|${cookie.path ?? '/'}|${cookie.name}|${cookie.partitionKey ?? ''}`;

/**
 * What is kept, by browser: rules may send some sites of a profile to another one (browser.engineRules), and the two
 * must not take each other's place. The first part is at the top of the file, where versions up to 0.37 look; those
 * named no browser, and theirs goes to the one that asks.
 */
type Parts = Record<string, SessionCookieFile>;
type Copy = SessionCookieFile & { engine?: string; others?: Parts };
const fileOf = (config: AppConfig, profile: string) => join(profileDataDir(config, profile), ENGINE_COOKIES);

function readParts(config: AppConfig, profile: string, engine = ''): Parts {
  const content = secretsOf(config).read(fileOf(config, profile), 'session-cookies');
  if (content === undefined) return {};
  const { engine: first = engine, others, ...part } = JSON.parse(content) as Copy;
  return { [first]: part, ...others };
}

function writeParts(config: AppConfig, profile: string, parts: Parts): void {
  const [first, ...others] = Object.entries(parts).filter(([, part]) => restorable(part).length), path = fileOf(config, profile);
  if (!first) { secretsOf(config).remove(path); return; }
  const copy: Copy = { ...first[1], ...(first[0] ? { engine: first[0] } : {}), ...(others.length ? { others: Object.fromEntries(others) } : {}) };
  secretsOf(config).write(path, 'session-cookies', JSON.stringify(copy));
}

/** The person wants no sessions kept. What else a part holds is there because the browser cannot keep it. */
function dropSessions(config: AppConfig, profile: string): void {
  try { writeParts(config, profile, Object.fromEntries(Object.entries(readParts(config, profile)).map(([engine, part]) => [engine, { ...part, cookies: part.cookies.filter(lasts) }]))); }
  // One that cannot be opened signs nobody in.
  catch { removeParts(config, profile); }
}

function removeParts(config: AppConfig, profile: string): void {
  try { secretsOf(config).remove(fileOf(config, profile)); } catch { /* the folder is removed with the profile */ }
}

/** How often the sign-ins of a profile were given up. A browser that was running then writes them no more. */
const given = new WeakMap<object, Map<string, number>>();
const givenUp = (config: AppConfig, profile: string) => given.get(config)?.get(profile) ?? 0;

/** Look after the sign-ins of a browser that was just started, until it ends. `lastLook`: before it is closed, while it still answers. */
export async function tendSignIns(config: AppConfig, profile: string, engine: ConcreteEngine, context: Jar & Pick<BrowserContext, 'pages'>, ranOn = false): Promise<{ stop(): void; lastLook(): Promise<void> }> {
  if (isAnonymousProfile(config, profile)) return { stop: () => undefined, lastLook: async () => undefined };
  const stop = lookAtCookies(context);
  await keepSignIns(config, profile, engine, context, ranOn);
  return { stop, lastLook: () => lookNow(context, true) };
}

/**
 * Give a browser that was just started the sign-ins of its last run, and keep a sealed copy each time its cookies are
 * looked at (parkedCookies.ts). `ranOn`: it was running all the time (#142), so what it lacks was deleted on purpose.
 */
export async function keepSignIns(config: AppConfig, profile: string, engine: ConcreteEngine, context: Jar, ranOn = false): Promise<void> {
  if (isAnonymousProfile(config, profile)) return;
  let warned = false;
  const failed = (error: unknown) => {
    if (!warned) console.error(`Waymark could not keep the sign-ins of ${profile}: ${error instanceof Error ? error.message : String(error)}`);
    warned = true;
  };
  // A browser that keeps no sign-in is still a browser.
  await begin(config, profile, engine, context, ranOn, failed).catch(failed);
}

async function begin(config: AppConfig, profile: string, engine: ConcreteEngine, context: Jar, ranOn: boolean, failed: (error: unknown) => void): Promise<void> {
  const key = engineStorageKey(config, profile, engine);
  const parts = () => { try { return readParts(config, profile, key === 'kernel' ? 'chromium' : key); } catch (error) { failed(error); return {}; } };
  await savedSignIns().check();
  if (config.browser.persistSessionCookies === false) dropSessions(config, profile);
  const part = secretsOf(config).usable() ? parts()[key] : undefined;
  // Once Windows could not encrypt the cookies of this browser, all of them stay in the copy: the next start may be in such a session again.
  const all = part?.cookies.some(lasts) ? () => true : () => savedSignIns().last === 'fails';
  const keepsAll = () => encryptsItsCookies(engine) && all() && hasOwnKey(config);
  if (!ranOn) await handBack(config, context, profile, part).catch(failed);

  const since = givenUp(config, profile);
  let last = '', emptied = false;
  const save = (cookies: Cookies, sure: boolean) => {
    // Asked each time: the person may switch it on or off while the browser runs.
    const sessions = keepsSessions(config, profile), everything = keepsAll();
    if (!sessions && !everything) { last = ''; return; }
    const kept = cookies.filter(cookie => lasts(cookie) ? everything : sessions), text = JSON.stringify(kept);
    if (text === last || givenUp(config, profile) !== since) return;
    // A browser on its way out may answer with nothing. Only a jar that stays empty is a person who signed out everywhere.
    if (!kept.length && !emptied && !sure) { emptied = true; return; }
    emptied = false;
    writeParts(config, profile, { ...parts(), [key]: { savedAt: Date.now(), cookies: kept } });
    last = text;
  };
  copyCookies(context, (cookies, sure) => { try { save(cookies, sure); } catch (error) { failed(error); } });
}

async function handBack(config: AppConfig, context: Jar, profile: string, part: SessionCookieFile | undefined): Promise<void> {
  const usable: Kept[] = restorable(part), sessions = config.browser.persistSessionCookies !== false;
  if (!part || !usable.length) { noteCookieRestore({ restored: 0, snapshot: sessions ? part?.cookies.length ? 'stale' : 'none' : 'disabled' }, undefined, profile); return; }
  const now = Date.now() / 1000, present = new Set((await context.cookies()).map(keyOf));
  const missing = usable.filter(cookie => !present.has(keyOf(cookie)) && (lasts(cookie) ? Number(cookie.expires) > now : sessions))
    .map(cookie => ({ ...toPlaywright(cookie), ...(cookie.partitionKey ? { partitionKey: cookie.partitionKey, _crHasCrossSiteAncestor: cookie._crHasCrossSiteAncestor } : {}) }));
  // One cookie the browser refuses must not cost the others; what did not arrive is read back and named (#87).
  const { applied, rejected } = await writeCookies(context, missing);
  noteCookieRestore({ savedAt: part.savedAt, restored: applied, snapshot: 'restored', ...(rejected.length ? { rejected } : {}) }, undefined, profile);
  if (rejected.length) console.error(`Waymark could not give back ${rejected.length} sign-in cookie(s): ${rejected.slice(0, 5).map(item => `${item.name} on ${item.domain} (${item.reason})`).join(', ')}`);
}

/** The person switched it off: what was kept of sessions goes now, not at the next start. */
export function forgetSessions(config: AppConfig): void {
  for (const profile of profileNames(config)) {
    writeSnapshot(secretsOf(config), profileDataDir(config, profile), { savedAt: Date.now(), cookies: [] });
    dropSessions(config, profile);
  }
}

/** The profile is gone, holds another computer's version or became another device, so its sign-ins go too. */
export function forgetSignIns(config: AppConfig, profile: string): void {
  const all = given.get(config) ?? new Map<string, number>();
  given.set(config, all.set(profile, givenUp(config, profile) + 1));
  removeParts(config, profile);
}
