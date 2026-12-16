import { net, type Cookie, type WebContents } from 'electron';
import type { LoginForm } from '../../browser/login/form.js';
import type { LoginSecret } from '../../core/login/Vault.js';
import type { Target } from './target.js';
import { sendExternal } from './externalTransport.js';
import { formBody, landing } from './submission.js';

interface Result { destination: string; sessionIssued: boolean }

// Native redirect handling is manual. Never follow a redirect with the POST body,
// send it through a renderer/service worker, or expose response bodies to the agent.
function submit(contents: WebContents, target: Target, form: LoginForm, entry: LoginSecret, signal: AbortSignal) {
  return new Promise<Result | undefined>(resolve => {
    const request = net.request({
      session: contents.session, url: target.scope.action, method: 'POST',
      redirect: 'manual', credentials: 'include'
    });
    // Chromium removes Set-Cookie from redirect callbacks. Only count a cookie actually
    // accepted by this exact session for this host, never retain its name or value.
    const cookies = contents.session.cookies;
    const host = new URL(target.scope.origin).hostname;
    const paths = new Set<string>();
    const changed = (_: unknown, cookie: Cookie, _cause: string, removed: boolean) => {
      if (removed || !cookie.httpOnly || !cookie.secure || !cookie.hostOnly || cookie.domain !== host ||
          (cookie.expirationDate !== undefined && cookie.expirationDate <= Date.now() / 1000)) return;
      paths.add(cookie.path ?? '/');
    };
    cookies.on('changed', changed);
    let done = false;
    const finish = (result?: Result) => {
      if (done) return;
      done = true;
      cookies.removeListener('changed', changed);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      resolve(result);
      request.abort();
    };
    const cancel = () => finish();
    const timer = setTimeout(cancel, 15000);
    signal.addEventListener('abort', cancel, { once: true });
    request.on('error', cancel);
    request.once('response', cancel);
    request.once('login', (_info, callback) => { callback(); cancel(); });
    request.once('redirect', (status, method, location) => {
      try {
        const destination = method === 'GET' && landing(status, location, target, entry);
        const path = destination ? new URL(destination).pathname : '';
        const sessionIssued = [...paths].some(p => p === path || path.startsWith(p.endsWith('/') ? p : p + '/'));
        finish(destination ? { destination, sessionIssued } : undefined);
      } catch { cancel(); }
    });
    try {
      request.setHeader('Content-Type', 'application/x-www-form-urlencoded');
      request.setHeader('Origin', target.scope.origin);
      request.end(formBody(form, entry));
    } catch { cancel(); }
  });
}

async function checkLanding(contents: WebContents, url: string) {
  let ok = false;
  const arrived = (_: unknown, actual: string, status: number) => { ok = actual === url && status === 200; };
  contents.once('did-navigate', arrived);
  try { await contents.loadURL(url); }
  finally { contents.removeListener('did-navigate', arrived); }
  if (!ok || contents.isDestroyed() || contents.getURL() !== url) return false;
  const clear = await contents.executeJavaScriptInIsolatedWorld(14659, [
    { code: `!!document.body && !document.querySelector('input[type="password" i],input[autocomplete~="one-time-code" i]')` }
  ]);
  return clear === true && !contents.isDestroyed() && contents.getURL() === url;
}

export async function sendLogin(target: Target, form: LoginForm, entry: LoginSecret, signal: AbortSignal) {
  if ('page' in target.tab) return sendExternal(target.tab.page, target, form, entry, signal);
  const { contents } = target.tab;
  if (signal.aborted || contents.isDestroyed() || contents.isLoadingMainFrame()) return false;
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const navigation = (details: Electron.WebContentsDidStartNavigationEventParams) => {
    if (details.isMainFrame) cancel();
  };
  contents.on('did-start-navigation', navigation);
  contents.once('destroyed', cancel);
  const combined = AbortSignal.any([signal, stop.signal]);
  let result: Result | undefined;
  try {
    result = await submit(contents, target, form, entry, combined);
  } finally {
    contents.removeListener('did-start-navigation', navigation);
    contents.removeListener('destroyed', cancel);
  }
  if (combined.aborted || !result || !result.sessionIssued || contents.isDestroyed() ||
      contents.getURL() !== target.scope.origin + target.scope.path) return false;
  return await checkLanding(contents, result.destination) && !signal.aborted;
}
