import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright-core';
import { runAgent } from '../agent.js';
import { agentActor, WaymarkBackend } from '../backend.js';
import { createRuntime } from '../config.js';
import { guardAttempt } from '../navGuard.js';
import { DomObserver } from '../observe.js';
import { clearBrowserState, closeOtherPages } from '../runners.js';
import { ready, remoteAgentDeps, type ExecutorContext } from './child.js';

/**
 * The browser executor inside the isolated child: the same steps as runners.BrowserAttemptRunner (cleared state, one
 * tab, the navigation guard, the DOM observer, the agent loop), but the only site origin is the child's loopback
 * forwarder, the model and the ledger are the coordinator's, and the attempt clock is the one the coordinator started.
 * The result is sent as soon as the loop ends (the coordinator cuts business writes off then); cleanup follows and is
 * reported with whether every page of the attempt is confirmed closed.
 */

async function probe(page: Page) {
  return await page.evaluate(async () => {
    const idb = typeof indexedDB !== 'undefined' && 'databases' in indexedDB ? (await indexedDB.databases()).length : null;
    const cache = typeof caches !== 'undefined' ? (await caches.keys()).length : null;
    return { cookies: document.cookie ? document.cookie.split(';').length : 0, local_storage: localStorage.length, session_storage: sessionStorage.length, indexed_db: idb, cache_storage: cache };
  });
}

/** The repository (or the image's copy of it): the runtime reads its default configuration relative to the working directory. */
const codeRoot = fileURLToPath(new URL('../../..', import.meta.url));

export async function runBrowserAttempt(x: ExecutorContext): Promise<void> {
  const { channel, issue, forwarder } = x, origin = forwarder.origin, setupStarted = performance.now();
  process.chdir(codeRoot);
  const { runtime, dir } = await createRuntime(issue.wait_policy as Parameters<typeof createRuntime>[0]);
  let cleanup = { clean: true, reason: null as string | null };
  try {
    const tab = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
    const page = await runtime.getPage(tab.id);
    const before = new Set(page.context().pages());
    await clearBrowserState(page, [origin]);
    let op: string | null = null;
    const guard = await guardAttempt(page, [origin], { attempt_id: issue.attempt_id, op: () => op });
    const observer = await DomObserver.attach(page);
    await runtime.navigateAction(tab.id, 'url', `${origin}${issue.start_path}`);
    const seen = await probe(page);
    const left = Object.entries(seen).filter(([, n]) => n !== 0 && n !== null);
    if (left.length) {
      channel.send({ type: 'attempt.ready', setup_ms: Math.round(performance.now() - setupStarted), browser_witness: seen });
      throw new Error(`browser state not clean before the attempt (${left.map(([k, n]) => `${k} ${n}`).join(', ')})`);
    }
    await observer.markStart();
    const deadline = await ready(channel, performance.now() - setupStarted, seen);
    const deps = remoteAgentDeps(x);
    const result = await runAgent({ ...deps, issue: { task_id: issue.task_id, intent: issue.intent, startUrl: `${origin}${issue.start_path}`, allowedOrigins: [origin] }, backend: new WaymarkBackend(runtime, tab.id, page, agentActor(issue.attempt_id), guard), deadline, onDispatch: id => { op = id; } });
    channel.send({ type: 'attempt.result', outcome: result.outcome, stop_reason: result.stop_reason, done_status: result.done_status, answer: result.answer, counts: result.counts, timings: { model_wait_ms: Math.round(result.timings.model_wait_ms), backoff_ms: Math.round(result.timings.backoff_ms), tool_ms: Math.round(result.timings.tool_ms) }, executed: result.executed, error: null });
    const dom = await observer.cutoff();
    const closed = await closeOtherPages(page, before);
    await guard.release();
    await runtime.tabs('close', tab.id).catch(() => undefined);
    const open = page.context().pages().filter(p => !before.has(p) || p === page).filter(p => !p.isClosed());
    if (open.length) cleanup = { clean: false, reason: `${open.length} page(s) of the attempt still open` };
    await channel.request({ type: 'attempt.closed', dom, blocked_requests: [...guard.blocked(), ...forwarder.refused.map(r => `forwarder ${r}`)].slice(0, 500), opened: { pages: guard.pagesOpened(), downloads: guard.downloads() }, browser_witness: { cleared: [origin], ...seen, tabs_closed_after: closed }, cleanup });
  } finally {
    await runtime.close().catch(() => undefined);
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* the browser may still hold a file */ }
  }
}
