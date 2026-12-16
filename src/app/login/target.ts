import type { WebContents } from 'electron';
import type { Page } from 'playwright-core';
import { createHash, randomUUID } from 'node:crypto';
import { inspectLoginForm, type LoginForm } from '../../browser/login/form.js';
import type { LoginScope } from '../../core/login/Vault.js';

export interface ExternalTab { profile: string; engine: 'chrome' | 'edge' | 'chromium'; page: Page; path: string }
export type BoundTab = { contents: WebContents; profile: string } | ExternalTab;
export interface Target {
  tab: BoundTab;
  session: object;
  scope: LoginScope;
  document: string;
  ref?: string;
  fingerprint: string;
}
export type ResolveTab = () => BoundTab | undefined;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Scan = { form: LoginForm; ref?: string; document: string };

// This code runs only in a separate JS world and never receives credentials.
function scanSource() {
  return `(() => {
    const form = (${inspectLoginForm.toString()})();
    if (!form) return;
    const submit = document.querySelectorAll('button,input')[form.submitIndex];
    const ref = submit?.getAttribute('data-agent-ref');
    const unique = /^e[0-9]+$/.test(ref) && document.querySelectorAll('[data-agent-ref="' + ref + '"]').length === 1;
    return { form, ref: unique ? ref : undefined, document: globalThis.__wmLoginDocument ??= '${randomUUID()}' };
  })()`;
}

async function inspectExternal(page: Page, url: string): Promise<Scan | undefined> {
  const session = await page.context().newCDPSession(page);
  try {
    const { frame } = (await session.send('Page.getFrameTree')).frameTree;
    if (frame.url !== url || !frame.loaderId || frame.unreachableUrl || frame.parentId) return;
    const { executionContextId } = await session.send('Page.createIsolatedWorld', {
      frameId: frame.id, worldName: 'waymark-login-inspection'
    });
    const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
      expression: scanSource(), contextId: executionContextId, returnByValue: true, silent: true
    });
    if (exceptionDetails || !result.value) return;
    const after = (await session.send('Page.getFrameTree')).frameTree.frame;
    if (after.id !== frame.id || after.loaderId !== frame.loaderId || after.url !== url) return;
    const snapshot = result.value as Scan;
    return { ...snapshot, document: frame.id + ':' + frame.loaderId };
  } finally { await session.detach().catch(() => undefined); }
}

function sameTab(tab: BoundTab, next?: BoundTab): boolean {
  if (!next || next.profile !== tab.profile) return false;
  if ('page' in tab) return 'page' in next && tab.page === next.page && tab.engine === next.engine && tab.path === next.path;
  return 'contents' in next && tab.contents === next.contents;
}

async function scan(resolve: ResolveTab) {
  const tab = resolve();
  if (!tab) return;
  const address = () => 'page' in tab ? tab.page.url() : tab.contents.getURL();
  const url = new URL(address());
  if (url.protocol !== 'https:' || url.href !== url.origin + url.pathname) return;
  const external = 'page' in tab;
  const path = external ? [tab.engine, tab.path] : tab.contents.session.getStoragePath();
  if (!path || (!external && tab.contents.isLoadingMainFrame())) return;
  const result: Scan | undefined = external ? await inspectExternal(tab.page, url.href)
    : await tab.contents.executeJavaScriptInIsolatedWorld(14659, [{ code: scanSource() }]);
  if (!result || !sameTab(tab, resolve()) || address() !== url.href) return;
  const { form, document, ref } = result;
  const scope: LoginScope = {
    origin: url.origin, path: url.pathname, action: form.action, profile: tab.profile,
    username: form.username, password: form.password,
    partition: digest([path, form.hidden.map(([name]) => name), form.submit])
  };
  const session = external ? tab.page.context() : tab.contents.session;
  const target: Target = { tab, session, scope, ref, document, fingerprint: digest(form) };
  return { target, form };
}

export function matches(original: Target, next?: Target): boolean {
  return !!next && original.session === next.session && sameTab(original.tab, next.tab) && original.document === next.document &&
    original.fingerprint === next.fingerprint && JSON.stringify(original.scope) === JSON.stringify(next.scope);
}

export async function inspect(resolve: ResolveTab): Promise<Target | undefined> {
  return (await scan(resolve))?.target;
}

export async function recheck(resolve: ResolveTab, target: Target, agent: boolean) {
  const current = await scan(resolve);
  if (!current || !matches(target, current.target) || (agent && (!target.ref || current.target.ref !== target.ref))) return;
  return current.form;
}
