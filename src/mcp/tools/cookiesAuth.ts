import { z } from 'zod';
import { siteList } from '../normalize.js';
import type { ToolContext } from './context.js';

const profileArg = z.string().min(1).max(32).optional();

/** The cookies and auth_status tools (#8): export/import, discovery and read-only reuse of local browser logins. */
export function registerCookiesAuth({ server, runtime, wrap }: ToolContext) {
  server.registerTool('cookies', {
    description: 'Carry logins between browsers. action "sources" lists the local browsers whose cookies can be reused — each with browser, profile, channel (cdp | browseros-mcp | sqlite), encryption and whether it is locked (open) — and returns no cookie values. action "export" returns this profile\'s cookies (optionally only for domains). action "import" adds cookies from one of: cookies (CDP/Playwright/Electron objects), fromCdp (another Chromium\'s DevTools endpoint, e.g. http://127.0.0.1:9222), or fromBrowser (a browser name from sources, optionally "browser:profile") which reads that browser\'s cookies read-only — live over DevTools/BrowserOS when it is running, else from the on-disk store. domains limits by domain; for fromBrowser the login/SSO companion hosts of each domain are added too (includeSso:false to opt out). App-Bound (v20) cookies are reported as skipped. Session cookies persist across Waymark restarts. profile: which profile to read/write (default when left out); an anonymous profile refuses fromBrowser unless allowAnonymousImport:true. Cookie values and keys never enter the audit ledger.',
    inputSchema: {
      action: z.enum(['export', 'import', 'sources']),
      domains: z.array(z.string()).optional(),
      cookies: z.array(z.object({ name: z.string(), value: z.string(), domain: z.string() }).passthrough()).optional(),
      fromCdp: z.string().url().optional(),
      fromBrowser: z.string().min(1).max(60).optional(),
      includeSso: z.boolean().optional(),
      allowAnonymousImport: z.boolean().optional(),
      profile: profileArg
    }
  }, wrap('cookies', async args => {
    if (args.action === 'sources') return runtime.cookieSources();
    return runtime.cookies(args.action, {
      domains: args.domains, cookies: args.cookies, fromCdp: args.fromCdp, fromBrowser: args.fromBrowser,
      includeSso: args.includeSso, allowAnonymousImport: args.allowAnonymousImport, profile: args.profile
    });
  }));

  server.registerTool('auth_status', {
    description: 'Is this browser signed in to these sites? Each site is judged by the site itself, in one call: with a recipe (built in: github.com, google.com, x.com, claude.ai; more in the owner\'s auth.recipes) one GET with the site\'s cookies, outside every tab and without running page scripts (method "probe:recipe"); another site given as an address is fetched with and without cookies and compared ("probe:compare"); mode "cookies" only reads cookie metadata and sends nothing. sites: hosts or addresses; left out, the recipe sites that have cookies plus the owner\'s auth.sites. Each site: state (logged_in, logged_out, unknown, skipped), confidence, method, evidence, and when signed in session (cookie expiry; the server may end a session sooner). Answers are reused for 60 s (refresh:true asks again). account:true adds the account name where the recipe can read it. Cookie values are never returned. The first call after Waymark starts also has cookieRestore: whether session cookies came back after the restart. profile: check that profile\'s sign-ins (default when left out); with profiles configured the result names its profile and lists the others.',
    inputSchema: {
      sites: z.union([z.array(z.string().min(1).max(2000)), z.string().max(4000)]).optional(), mode: z.enum(['probe', 'cookies']).optional(),
      refresh: z.boolean().optional(), account: z.boolean().optional(), profile: profileArg
    }
  }, wrap('auth_status', async args => runtime.authStatus({ sites: siteList(args.sites), mode: args.mode, refresh: args.refresh, account: args.account, profile: args.profile })));
}

export { registerCookiesAuth as registerCookiesAuthTools };
