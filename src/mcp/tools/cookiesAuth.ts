import { z } from 'zod';
import { IMPORT_PARTS } from '../../browser/auth/ProfileImport.js';
import { siteList } from '../normalize.js';
import type { ToolContext } from './context.js';

const profileArg = z.string().min(1).max(32).optional();

/** The cookies and auth_status tools (#8): export/import, discovery and read-only reuse of local browser logins. */
export function registerCookiesAuth({ server, runtime, wrap }: ToolContext) {
  server.registerTool('cookies', {
    description: 'Carry logins between browsers. "sources" lists local browsers to reuse cookies of (browser, profile, channel cdp | browseros-mcp | sqlite, encryption, locked), no values. "export" returns this profile\'s cookies (optionally for domains). "import" adds cookies from cookies (CDP/Playwright/Electron objects), fromCdp (another Chromium\'s DevTools endpoint, e.g. http://127.0.0.1:9222) or fromBrowser (a name from sources, optionally "browser:profile"), read-only, live when it runs, else from disk. domains limits by domain; with fromBrowser or fromCdp each domain\'s login/SSO hosts come too (includeSso:false opts out). includeStorage:true (fromCdp) also copies localStorage of the source\'s open tabs. parts (fromBrowser) takes more than cookies: storage (localStorage, sessionStorage, IndexedDB of domains), bookmarks, history; the last two want this profile\'s browser closed. The reply lists cookies the browser refused (rejected), fingerprint-bound ones (fingerprintBound), skipped App-Bound ones (v20Skipped). Session cookies outlive restarts. profile: which profile (default if none); an anonymous/pool profile refuses fromBrowser unless allowAnonymousImport:true. Values and keys never enter the audit ledger.',
    inputSchema: {
      action: z.enum(['export', 'import', 'sources']),
      domains: z.array(z.string()).optional(),
      cookies: z.array(z.object({ name: z.string(), value: z.string(), domain: z.string() }).passthrough()).optional(),
      fromCdp: z.string().url().optional(),
      fromBrowser: z.string().min(1).max(60).optional(),
      includeSso: z.boolean().optional(),
      allowAnonymousImport: z.boolean().optional(),
      includeStorage: z.boolean().optional(),
      parts: z.array(z.enum(IMPORT_PARTS)).optional(),
      profile: profileArg
    }
  }, wrap('cookies', async args => {
    if (args.action === 'sources') return runtime.cookieSources();
    return runtime.cookies(args.action, {
      domains: args.domains, cookies: args.cookies, fromCdp: args.fromCdp, fromBrowser: args.fromBrowser,
      includeSso: args.includeSso, allowAnonymousImport: args.allowAnonymousImport, includeStorage: args.includeStorage, parts: args.parts, profile: args.profile
    });
  }));

  server.registerTool('auth_status', {
    description: 'Is this browser signed in to these sites? Each site is judged by the site itself: with a recipe (built in for github.com, google.com, youtube.com, reddit.com, weibo.com and more, or auth.recipes) one GET with the site\'s cookies, outside every tab and without running page scripts (method "probe:recipe"); another site given as an address is fetched with and without cookies and compared ("probe:compare"); mode "cookies" only reads cookie metadata and sends nothing. sites: hosts or addresses; left out, the recipe sites that have cookies plus the owner\'s auth.sites. Each site: state (logged_in, logged_out, unknown, skipped), confidence, method, evidence, and when signed in session (cookie expiry; the server may end a session sooner). Answers are reused for 60 s (refresh:true asks again). account:true adds the account name where the recipe can read it. Cookie values are never returned. The first call after a start has cookieRestore: whether session cookies came back, and rejectedCount if the browser refused some. profile: check that profile\'s sign-ins (default when left out); with profiles configured the result names its profile and lists the others.',
    inputSchema: {
      sites: z.union([z.array(z.string().min(1).max(2000)), z.string().max(4000)]).optional(), mode: z.enum(['probe', 'cookies']).optional(),
      refresh: z.boolean().optional(), account: z.boolean().optional(), profile: profileArg
    }
  }, wrap('auth_status', async args => runtime.authStatus({ sites: siteList(args.sites), mode: args.mode, refresh: args.refresh, account: args.account, profile: args.profile })));
}

export { registerCookiesAuth as registerCookiesAuthTools };
