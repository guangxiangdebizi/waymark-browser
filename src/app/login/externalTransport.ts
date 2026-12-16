import type { APIResponse, Frame, Page } from 'playwright-core';
import type { LoginForm } from '../../browser/login/form.js';
import type { LoginSecret } from '../../core/login/Vault.js';
import type { Target } from './target.js';
import { formBody, landing } from './submission.js';

async function acceptedSession(page: Page, response: APIResponse, destination: string) {
  const issued = response.headersArray()
    .filter(h => h.name.toLowerCase() === 'set-cookie' && !/;\s*domain\s*=/i.test(h.value))
    .map(h => h.value.split(';', 1)[0]);
  if (!issued.length) return false;
  const host = new URL(destination).hostname;
  return (await page.context().cookies(destination)).some(cookie =>
    cookie.domain === host && cookie.secure && cookie.httpOnly && cookie.value &&
    issued.includes(cookie.name + '=' + cookie.value));
}

// Only direct, Waymark-owned contexts reach here. BrowserContext.request uses that
// context's cookie jar without putting the password in renderer JS or CDP.
export async function sendExternal(page: Page, target: Target, form: LoginForm, entry: LoginSecret, signal: AbortSignal) {
  const address = target.scope.origin + target.scope.path;
  let changed = false;
  const stale = () => signal.aborted || changed || page.isClosed() || page.context() !== target.session;
  if (stale() || page.url() !== address || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') return false;
  const navigated = (frame: Frame) => { if (frame === page.mainFrame()) changed = true; };
  page.on('framenavigated', navigated);
  let destination: string | undefined;
  let result: APIResponse | undefined;
  try {
    result = await page.request.post(target.scope.action, {
      data: formBody(form, entry), timeout: 15000, maxRedirects: 0, maxRetries: 0,
      ignoreHTTPSErrors: false, failOnStatusCode: false,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: target.scope.origin }
    });
    if (stale()) return false;
    const location = result.headers().location;
    destination = location && landing(result.status(), location, target, entry);
    if (!destination || !await acceptedSession(page, result, destination)) return false;
  } finally {
    await result?.dispose().catch(() => undefined);
    page.off('framenavigated', navigated);
  }
  if (stale() || page.url() !== address) return false;
  const response = await page.goto(destination, { waitUntil: 'domcontentloaded', timeout: 15000 });
  if (stale() || response?.status() !== 200 || response.request().redirectedFrom() || page.url() !== destination) return false;
  const remaining = await page.locator('input[type="password" i],input[autocomplete~="one-time-code" i]').count();
  return remaining === 0 && !stale() && page.url() === destination;
}
