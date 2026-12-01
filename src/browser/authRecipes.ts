// Site recipes for auth_status (docs/auth-status.md): which address tells a signed-in visitor from a signed-out one,
// and how to read the answer. A recipe only describes a GET; Waymark sends it with the site's own cookies and never runs
// the page. Built-in recipes are marked verified: false until they have been checked against real accounts.

/**
 * One way a probe response can look. Every field given must match; a list of matchers (loggedIn / loggedOut) matches
 * when any of them does.
 */
export interface AuthMatcher {
  /** Status of the response the probe ended on: one code or a list. */
  status?: number | number[];
  /**
   * A redirect (3xx) whose Location, resolved against the request, starts with this: a path such as "/login"
   * (compared with the path, on any host) or an absolute address such as "https://accounts.google.com/".
   */
  redirectTo?: string;
  /** The address the probe ended on (after the redirects it was allowed to follow) contains this. */
  urlIncludes?: string;
  /** The first 256 KB of the body contain this text. */
  bodyIncludes?: string;
  /** The first 256 KB of the body do not contain this text. */
  bodyExcludes?: string;
  /** The first 256 KB of the body match this regular expression (case-insensitive). */
  bodyMatches?: string;
}

export interface AuthRecipe {
  /** The site, as a host name: github.com. It also covers its subdomains (www.github.com). */
  site: string;
  /** Other hosts that belong to the same sign-in (twitter.com for x.com). */
  aliases?: string[];
  probe: {
    /** The one address that is requested: a page only signed-in visitors get. Its host must belong to the site. */
    url: string;
    /** Redirects to follow before matching (default 0: the first answer is matched, as most sites redirect to sign-in). */
    follow?: number;
    loggedIn: AuthMatcher | AuthMatcher[];
    loggedOut: AuthMatcher | AuthMatcher[];
  };
  /** Cookies that carry the session. Their names (never values) may appear in results. */
  sessionCookies?: string[];
  /** Where the account's display name is (returned only with account: true, never written to the ledger). */
  account?: { meta?: string; regex?: string };
  /** False until someone checked the recipe against real signed-in and signed-out accounts. */
  verified?: boolean;
  note?: string;
}

/**
 * Built in. Every one is unverified: the addresses and markers are what the sites served when this was written and
 * must be checked against real accounts (docs/auth-status.md lists how). Unverified recipes report confidence
 * "medium" instead of "high".
 */
export const BUILTIN_RECIPES: AuthRecipe[] = [
  {
    site: 'github.com',
    probe: { url: 'https://github.com/settings/profile', loggedIn: { status: 200 }, loggedOut: { redirectTo: '/login' } },
    // logged_in=yes outlives the session; only user_session says the session is there.
    sessionCookies: ['user_session', '__Host-user_session_same_site'],
    account: { meta: 'user-login' },
    verified: false
  },
  {
    site: 'google.com',
    // The address Chrome itself uses to list the signed-in Google accounts: a JSON array, empty when signed out.
    probe: {
      url: 'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard',
      loggedIn: { status: 200, bodyMatches: '"gaia\\.l\\.a",' },
      loggedOut: [{ status: 200, bodyMatches: '^\\s*\\[\\s*"gaia\\.l\\.a\\.r"\\s*,\\s*\\[\\s*\\]' }, { redirectTo: 'https://accounts.google.com/' }]
    },
    sessionCookies: ['SID', '__Secure-1PSID', '__Secure-3PSID'],
    account: { regex: '"gaia\\.l\\.a",\\s*\\d+,\\s*"([^"]*)"' },
    verified: false,
    note: 'If ListAccounts stops answering, https://myaccount.google.com/ (200 signed in, 302 to accounts.google.com signed out) is the fallback.'
  },
  {
    site: 'x.com',
    aliases: ['twitter.com'],
    probe: { url: 'https://x.com/home', loggedIn: { status: 200 }, loggedOut: [{ redirectTo: '/i/flow/login' }, { redirectTo: '/login' }] },
    sessionCookies: ['auth_token'],
    verified: false
  },
  {
    site: 'claude.ai',
    probe: { url: 'https://claude.ai/api/organizations', loggedIn: { status: 200 }, loggedOut: { status: [401, 403] } },
    sessionCookies: ['sessionKey'],
    verified: false
  }
];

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
export function loadRecipes(extra: unknown[] | undefined, builtin: AuthRecipe[] = BUILTIN_RECIPES): { recipes: AuthRecipe[]; errors: string[] } {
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

/** The recipe for a host: the most specific site that covers it. */
export function recipeFor(recipes: AuthRecipe[], host: string): AuthRecipe | undefined {
  return recipes.filter(recipe => recipeCovers(recipe, host))
    .sort((a, b) => b.site.length - a.site.length)[0];
}
