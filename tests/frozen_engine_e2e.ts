// A page that hangs, and a browser that hangs (issue #224), with an installed Chrome or Edge, in about a minute:
//   npx tsx tests/frozen_engine_e2e.ts
// WAYMARK_E2E_BROWSER  the browser to run; left out: the installed Chrome, Edge or Chromium
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import type { AuditEvent } from '../src/audit/AuditLog.js';
import { browserPidOf } from '../src/browser/engine/ownedProcess.js';
import { externalTabs } from './fixtures/externalTabs.js';

const SILENT_MS = 4000;
const env = await externalTabs({
  browserPath: process.env.WAYMARK_E2E_BROWSER?.trim() || undefined,
  tune: config => {
    config.browser.hygiene = { ...config.browser.hygiene, browserSilentMs: SILENT_MS, maxConcurrentExternalBrowsers: 2 };
    config.profiles = { hangs: {}, other: {}, third: {} };
  }
});
const { runtime } = env;
const events = (action: string, profile: string) => runtime.audit.list(500).filter((event: AuditEvent) => event.action === action && (event.detail as { profile?: string })?.profile === profile);
async function timed<T>(work: () => Promise<T>) { const from = performance.now(), result = await work(); return { ms: Math.round(performance.now() - from), result }; }
async function fails(work: () => Promise<unknown>) { return await timed(async () => await work().then(() => assert.fail('it should not have worked'), (error: Error & { code?: string }) => error)); }

/** Stops the whole browser as it stands, connection and all. */
function suspend(pid: number): void {
  if (process.platform !== 'win32') { process.kill(-pid, 'SIGSTOP'); return; }
  const script = `Add-Type -Name N -Namespace W -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);'; [W.N]::NtSuspendProcess((Get-Process -Id ${pid}).Handle)`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', script]);
}

const open = async (profile: string, name: string) => {
  const { id } = await runtime.tabs('new', undefined, `${env.site}/${name}`, { profile }) as { id: number };
  return { id, page: await runtime.getPage(id) };
};
const pidOf = (tab: Awaited<ReturnType<typeof open>>) => browserPidOf(tab.page.context())!;

try {
  // 1. The page hangs, its browser does not.
  const looping = await open('hangs', 'loop'), beside = await open('hangs', 'beside'), pid = pidOf(looping);
  void looping.page.evaluate('setTimeout(() => { for (;;); }, 20)').catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 200));
  const script = await fails(() => runtime.evaluate(looping.id, 'document.title', { timeoutMs: 1500 }));
  assert.equal(script.result.code, 'TIMEOUT');
  assert.match(script.result.message, /did not answer within 1500 ms, so the script was not started/);
  assert.ok(script.ms < 3000, `evaluate took ${script.ms} ms`);
  assert.equal((await runtime.evaluate(beside.id, '1 + 1', { timeoutMs: 1500 }) as { result: number }).result, 2);
  const shut = await timed(() => runtime.tabs('close', looping.id));
  assert.ok(shut.ms < 10_000, `closing took ${shut.ms} ms`);
  const next = await timed(() => open('hangs', 'next'));
  assert.ok(next.ms < 30_000);
  assert.equal(pidOf(next.result), pid, 'the browser stayed');
  assert.equal(events('browser.unresponsive', 'hangs').length, 0);
  console.log(`1. a page in an endless loop: evaluate with timeoutMs 1500 ended after ${script.ms} ms, the tab closed in ${shut.ms} ms, the next opened in ${next.ms} ms, same browser`);

  // 2. The browser hangs. One cookie was there before it, and a sign-in for the session only came a few seconds ago (Waymark looks every ten).
  await next.result.page.context().addCookies([{ name: 'signed_in', value: 'yes', url: env.site, expires: Date.now() / 1000 + 86_400 }]);
  await runtime.tabs('close', next.result.id);
  await runtime.tabs('close', beside.id);
  const hung = await open('hangs', 'hung'), hungPid = pidOf(hung), launches = events('browser.launch', 'hangs').length;
  await hung.page.context().addCookies([{ name: 'session', value: 'yes', url: env.site }]);
  await open('other', 'busy');
  await new Promise(resolve => setTimeout(resolve, 11_000));
  suspend(hungPid);
  const failed = await fails(() => runtime.evaluate(hung.id, '1', { timeoutMs: 1000 }));
  assert.ok(failed.ms < 2500, `evaluate took ${failed.ms} ms`);
  // While it hangs, health answers and says so, the other profile works, and a third one gets the slot as soon as it is free.
  const [health, other, third, again] = await Promise.all([
    timed(() => runtime.health()), timed(() => open('other', 'more')), timed(() => open('third', 'waits')), timed(() => runtime.tabs('close', hung.id))
  ]);
  assert.ok(health.ms < 7000, `health took ${health.ms} ms`);
  // On a computer that has no time for anybody a browser may be silent three times as long (docs/profiles.md).
  const { recent: strained } = (runtime as unknown as { s: { health: { strain: { recent: boolean } } } }).s.health.strain, silentMs = SILENT_MS * (strained ? 3 : 1);
  assert.ok(other.ms < silentMs, `the other profile took ${other.ms} ms`);
  assert.ok(again.ms < silentMs + 6000 && third.ms < silentMs + 15_000, `closing took ${again.ms} ms, the third profile ${third.ms} ms${strained ? ', on a computer short of time' : ''}`);
  const [report] = events('browser.unresponsive', 'hangs');
  assert.deepEqual({ ...(report.detail as object), silentMs: 0 }, { profile: 'hangs', engine: runtime.externalEngine(other.result.page), pages: [hung.id], reason: 'silent', silentMs: 0 });
  assert.throws(() => process.kill(hungPid, 0), { code: 'ESRCH' });
  console.log(`2. a suspended browser: one call failed after ${failed.ms} ms, its tab was closed after ${again.ms} ms; health ${health.ms} ms, another profile ${other.ms} ms, a third in the free slot after ${third.ms} ms`);

  await runtime.tabs('close', third.result.id);
  const back = await timed(() => open('hangs', 'back'));
  assert.equal(events('browser.launch', 'hangs').length, launches + 1, 'one new browser');
  const signedIn = async (tab: Awaited<ReturnType<typeof open>>) => assert.deepEqual((await tab.page.evaluate('document.cookie') as string).split('; ').sort(), ['session=yes', 'signed_in=yes']);
  await signedIn(back.result);
  console.log(`3. the profile opened a tab in one new browser after ${back.ms} ms and is still signed in`);

  // 4. Nobody looks first: the call that opens a tab gets one of the browser after it, and its old tab says why it went.
  suspend(pidOf(back.result));
  const straight = await timed(() => open('hangs', 'straight'));
  assert.ok(straight.ms < 30_000, `it took ${straight.ms} ms`);
  await signedIn(straight.result);
  await assert.rejects(runtime.evaluate(back.result.id, '1'), { code: 'PAGE_CLOSED', message: /with its browser, which had stopped answering/ });
  console.log(`4. opening a tab in a suspended browser gave one of a new browser after ${straight.ms} ms, still signed in`);

  // 5. A person closes the profile while its browser hangs.
  const last = pidOf(straight.result);
  suspend(last);
  await (runtime as unknown as { s: { externalEngines: { closeProfile(name: string): Promise<void> } } }).s.externalEngines.closeProfile('hangs');
  assert.throws(() => process.kill(last, 0), { code: 'ESRCH' });
  console.log('5. closing the profile of a suspended browser ends it');
  console.log('FROZEN ENGINE E2E PASS');
} finally { await env.close(); }
