import type { Express, Request, Response } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { closeTabs, suspendTabs, takeClosed } from '../browser/hygiene/tabActs.js';
import { tabOverview, tidyTabs } from '../browser/hygiene/tabOverview.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import { errorPayload } from '../errors.js';
import type { TaskStore } from '../tasks/TaskStore.js';

/** The tabs of all tasks in one list, tidying up what finished tasks left (#209), and what a person does with single ones (#236). */
export function attachTabsApi(app: Express, runtime: BrowserRuntime, tasks: TaskStore, screen: { window: boolean; focus?: () => void }): void {
  const state = async () => { await runtime.launch(); return runtimeStateOf<RuntimeState>(runtime)!; };
  const usage = (res: Response, error: string) => { res.status(400).json({ error, code: 'USAGE' }); };
  /** A person's act on tabs GET /api/tabs named. Each is judged again when it happens. */
  const act = (path: string, work: (s: RuntimeState, ids: number[], req: Request) => Promise<object>) => app.post(path, async (req, res) => {
    const ids: unknown = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) { usage(res, `ids is a list of tabs, as GET /api/tabs names them.`); return; }
    try { const s = await state(); res.json({ ok: true, ...await runAs(LOCAL_UI_ACTOR, () => work(s, ids as number[], req)) }); }
    catch (error) { res.status(500).json(errorPayload(error)); }
  });
  app.get('/api/tabs', async (_req, res) => {
    try {
      const { counts, tabs } = await tabOverview(await state()), known = new Map([...new Set(tabs.flatMap(({ taskId }) => taskId ? [taskId] : []))].flatMap(id => { const task = tasks.get(id); return task ? [[id, task] as const] : []; }));
      res.set('Cache-Control', 'no-store').json({ counts, tabs, tasks: [...known.values()].map(({ id, name, client, status, endedAt }) => ({ id, name, client, status, endedAt })) });
    } catch (error) { res.status(500).json(errorPayload(error)); }
  });
  act('/api/tabs/tidy', (s, ids) => tidyTabs(s, ids));
  act('/api/tabs/close', (s, ids, req) => closeTabs(s, ids, req.body.anyway === true, id => runtime.tabs('close', id)));
  act('/api/tabs/suspend', (s, ids) => suspendTabs(s, ids));
  act('/api/tabs/reopen', async (s, ids) => {
    const opened: number[] = [], failed: string[] = [];
    for (const { url, title, profile } of takeClosed(s, ids)) {
      try { opened.push((await runtime.tabs('new', undefined, url, { profile, keepOnError: true }) as { id: number }).id); } catch { failed.push(title || url); }
    }
    return { opened, failed };
  });
  // To the tab: its window where there is one and the person is there, otherwise only loaded, for the live view (#230).
  app.post('/api/tabs/activate', async (req, res) => {
    const id: unknown = req.body?.id, show = req.body?.show !== false && screen.window;
    if (!Number.isSafeInteger(id) || (id as number) <= 0) { usage(res, 'id is a tab, as GET /api/tabs names it.'); return; }
    try {
      await state();
      await runAs(LOCAL_UI_ACTOR, async () => { if (show) await runtime.tabs('active', id as number); else await runtime.getPage(id as number); });
      if (show) screen.focus?.();
      res.json({ ok: true, page: id, window: show });
    } catch (error) { res.status(409).json(errorPayload(error)); }
  });
}
