import type { AuthMatcher, AuthRecipe } from '../core/options.js';
import { BUILTIN_SITE_PACKS } from '../core/plaza/builtinPacks.js';
export type { AuthMatcher, AuthRecipe };
// Site recipes for auth_status (docs/auth-status.md): which address tells a signed-in visitor from a signed-out one,
// and how to read the answer. A recipe only describes a GET; Waymark sends it with the site's own cookies and never runs
// the page. The built-in recipes marked verified were checked against signed-in and signed-out profiles on 2026-12-01.

/**
 * The sign-in probes of site packs (#129), in pack order; a pack's note on its probe stays in the pack. The recipes
 * marked verified were checked against signed-in and signed-out profiles on 2026-12-01; the others report confidence
 * "medium" until they are (docs/auth-status.md lists what to look for).
 */
export function recipesFromPacks(packs: Array<{ sitePack?: { signIn?: Record<string, unknown> } }>): AuthRecipe[] {
  return packs.flatMap(pack => {
    if (!pack.sitePack?.signIn) return [];
    const { note: _note, ...recipe } = pack.sitePack.signIn;
    return [recipe as unknown as AuthRecipe];
  });
}

/** Built in: the sign-in probes of the site packs that ship with Waymark (src/core/plaza/packs). */
export const BUILTIN_RECIPES: AuthRecipe[] = recipesFromPacks(BUILTIN_SITE_PACKS);

let fromPlaza: { recipes: AuthRecipe[]; generation: number } = { recipes: BUILTIN_RECIPES, generation: 0 };

/**
 * The plaza calls this when a site pack is installed, updated or rolled back: the probes of the packs in force replace
 * the built-in ones, without a Waymark release. Owner recipes in settings still win over both.
 */
export function useSitePackRecipes(recipes: AuthRecipe[]): void {
  fromPlaza = { recipes, generation: fromPlaza.generation + 1 };
}

/** The probes the site packs give now, and a number that changes whenever they do. */
export function sitePackRecipes(): { recipes: AuthRecipe[]; generation: number } { return fromPlaza; }

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** A host name or IPv4 address, lower case, without a port. */
export function isHost(value: string): boolean { return HOST.test(value); }

/** host is site or one of its subdomains. */
export function hostMatches(host: string, site: string): boolean {
  const h = host.toLowerCase().replace(/^\./, '');
  const s = site.toLowerCase().replace(/^\./, '');
  return h === s || h.endsWith(`.${s}`);
}

export function recipeCovers(recipe: AuthRecipe, host: string): boolean {
  return [recipe.site, ...recipe.aliases ?? []].some(site => hostMatches(host, site));
}

function checkMatcher(matcher: unknown, where: string): string[] {
  if (!matcher || typeof matcher !== 'object' || Array.isArray(matcher)) return [`${where} must be an object`];
  const m = matcher as Record<string, unknown>;
  const errors: string[] = [];
  const known = ['status', 'redirectTo', 'urlIncludes', 'bodyIncludes', 'bodyExcludes', 'bodyMatches'];
  for (const key of Object.keys(m)) if (!known.includes(key)) errors.push(`${where}.${key} is not a matcher field (${known.join(', ')})`);
  if (!Object.keys(m).some(key => known.includes(key))) errors.push(`${where} needs at least one of ${known.join(', ')}`);
  if (m.status !== undefined) {
    const codes = Array.isArray(m.status) ? m.status : [m.status];
    if (!codes.length || !codes.every(code => Number.isInteger(code) && (code as number) >= 100 && (code as number) <= 599)) errors.push(`${where}.status must be an HTTP status or a list of them`);
  }
  for (const key of ['redirectTo', 'urlIncludes', 'bodyIncludes', 'bodyExcludes', 'bodyMatches']) {
    if (m[key] !== undefined && (typeof m[key] !== 'string' || !(m[key] as string))) errors.push(`${where}.${key} must be non-empty text`);
  }
  if (typeof m.bodyMatches === 'string') { try { new RegExp(m.bodyMatches, 'i'); } catch (error) { errors.push(`${where}.bodyMatches is not a valid regular expression (${error instanceof Error ? error.message : error})`); } }
  return errors;
}

/** Problems with one recipe, as sentences; empty when it can be used. */
export function validateRecipe(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['a recipe must be an object'];
  const recipe = raw as Record<string, any>;
  const name = typeof recipe.site === 'string' ? recipe.site : '(no site)';
  const errors: string[] = [];
  if (typeof recipe.site !== 'string' || !isHost(recipe.site.toLowerCase())) errors.push('site must be a host name such as github.com');
  if (recipe.aliases !== undefined && !(Array.isArray(recipe.aliases) && recipe.aliases.every((alias: unknown) => typeof alias === 'string' && isHost(alias.toLowerCase())))) errors.push('aliases must be a list of host names');
  const probe = recipe.probe;
  if (!probe || typeof probe !== 'object') errors.push('probe is required: { url, loggedIn, loggedOut }');
  else {
    let url: URL | undefined;
    try { url = new URL(String(probe.url)); } catch { errors.push('probe.url must be an http(s) address'); }
    if (url && url.protocol !== 'https:' && url.protocol !== 'http:') errors.push('probe.url must be an http(s) address');
    if (url && (url.username || url.password)) errors.push('probe.url must not carry a user name or password');
    if (url && typeof recipe.site === 'string' && !recipeCovers({ site: recipe.site, aliases: Array.isArray(recipe.aliases) ? recipe.aliases : [], probe: probe }, url.hostname)) errors.push(`probe.url must be on ${recipe.site} (or one of its aliases), not ${url.hostname}`);
    if (probe.follow !== undefined && !(Number.isInteger(probe.follow) && probe.follow >= 0 && probe.follow <= 5)) errors.push('probe.follow must be a whole number from 0 to 5');
    for (const key of ['loggedIn', 'loggedOut'] as const) {
      const value = probe[key];
      if (value === undefined) { errors.push(`probe.${key} is required`); continue; }
      const list = Array.isArray(value) ? value : [value];
      if (!list.length) errors.push(`probe.${key} needs at least one matcher`);
      list.forEach((matcher: unknown, index: number) => errors.push(...checkMatcher(matcher, Array.isArray(value) ? `probe.${key}[${index}]` : `probe.${key}`)));
    }
  }
  if (recipe.sessionCookies !== undefined && !(Array.isArray(recipe.sessionCookies) && recipe.sessionCookies.every((cookie: unknown) => typeof cookie === 'string' && cookie))) errors.push('sessionCookies must be a list of cookie names');
  if (recipe.account !== undefined) {
    const account = recipe.account;
    if (!account || typeof account !== 'object' || (typeof account.meta !== 'string' && typeof account.regex !== 'string')) errors.push('account needs meta (a <meta name>) or regex (with one capture group)');
    else if (typeof account.regex === 'string') { try { new RegExp(account.regex, 'i'); } catch { errors.push('account.regex is not a valid regular expression'); } }
  }
  if (recipe.verified !== undefined && typeof recipe.verified !== 'boolean') errors.push('verified must be true or false');
  return errors.map(error => `auth.recipes ${name}: ${error}`);
}

/**
 * The recipes in force: the built-in ones, then the owner's (auth.recipes in the settings file). An owner's recipe for
 * a site replaces the built-in one; owner recipes count as verified unless they say otherwise. Invalid ones are left out
 * and reported.
 */
export function loadRecipes(extra: unknown[] | undefined, builtin: AuthRecipe[] = sitePackRecipes().recipes): { recipes: AuthRecipe[]; errors: string[] } {
  const bySite = new Map<string, AuthRecipe>();
  for (const recipe of builtin) bySite.set(recipe.site, recipe);
  const errors: string[] = [];
  for (const raw of extra ?? []) {
    const problems = validateRecipe(raw);
    if (problems.length) { errors.push(...problems); continue; }
    const recipe = raw as AuthRecipe;
    const site = recipe.site.toLowerCase();
    bySite.set(site, { ...recipe, site, aliases: recipe.aliases?.map(alias => alias.toLowerCase()), verified: recipe.verified ?? true });
  }
  return { recipes: [...bySite.values()], errors };
}

/**
 * The recipe for a host: the one whose covering name (site or alias) is most specific. On a tie the later one wins, so
 * an owner's recipe for weibo.cn is used before the built-in weibo.com recipe that lists weibo.cn as an alias.
 */
export function recipeFor(recipes: AuthRecipe[], host: string): AuthRecipe | undefined {
  const reach = (recipe: AuthRecipe) => Math.max(...[recipe.site, ...recipe.aliases ?? []].filter(site => hostMatches(host, site)).map(site => site.length));
  return recipes.map((recipe, index) => ({ recipe, index, length: recipeCovers(recipe, host) ? reach(recipe) : -1 }))
    .filter(item => item.length >= 0)
    .sort((a, b) => b.length - a.length || b.index - a.index)[0]?.recipe;
}
