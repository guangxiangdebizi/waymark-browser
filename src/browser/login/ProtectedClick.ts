import { setTimeout } from 'node:timers';
import type { Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import type { Captured } from '../perception/captureScript.js';

export interface LoginOffer { ref: string; execute: (guard: () => void, signal?: AbortSignal) => Promise<boolean> }
export type LoginHandle = string | { shellId: number; page: Page };
export interface LoginDriver {
  hasAccounts(): boolean;
  offer(target: LoginHandle): Promise<LoginOffer | undefined>;
}

// The grant stays outside the DOM, snapshot, audit log and wire protocol.
const grants = new WeakMap<Page, { grant: LoginOffer; owner: string }>();

interface LoginRuntime {
  driver?: { login?: LoginDriver };
  keyOf(actor: ReturnType<typeof currentActor>): string | undefined;
  externalEngines: { has(page: Page): boolean };
  ids: { get(page: Page): number | undefined };
  shellIds: { get(id: number): number | undefined };
  targetIdOf(page: Page): Promise<string | undefined>;
}

async function handle(s: LoginRuntime, page: Page): Promise<LoginHandle | undefined> {
  if (!s.externalEngines.has(page)) return s.targetIdOf(page);
  const id = s.ids.get(page);
  const shellId = id && s.shellIds.get(id);
  if (shellId) return { shellId, page };
}

export async function annotateLogin(s: LoginRuntime, page: Page, data: Captured) {
  grants.delete(page);
  const driver = s.driver?.login;
  if (!data.loginCandidate || !driver?.hasAccounts() || !page.url().startsWith('https:')) return;
  const owner = s.keyOf(currentActor());
  if (!owner) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    const grant = await Promise.race([
      handle(s, page).then(id => id ? driver.offer(id) : undefined),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 4000); })
    ]);
    if (!grant) return;
    const matches = data.items.filter(item => item.ref === grant.ref);
    if (matches.length !== 1 || matches[0].role !== 'button') return;
    matches[0].state += ' [protected login ready; click to submit]';
    grants.set(page, { grant, owner });
  } catch { /* Optional affordance: never make a normal snapshot depend on the keychain. */ }
  finally { clearTimeout(timer); }
}

export async function protectedClick(page: Page, ref: string, owner: string | undefined, guard: () => void, signal?: AbortSignal): Promise<boolean> {
  const active = grants.get(page);
  if (!active || active.grant.ref !== ref) return false;
  if (active.owner !== owner) throw new Error('Protected login belongs to another task.');
  grants.delete(page);
  if (!await active.grant.execute(guard, signal)) {
    throw new Error('Protected login changed, failed or was not confirmed. Check the page; do not retry automatically.');
  }
  return true;
}
