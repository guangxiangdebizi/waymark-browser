import type express from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { SseHub } from '../tasks/sseHub.js';

/** What tasks hold of an account they share, and the person's hand on it (#187). A person never waits for a claim. */
export function attachClaimsApi(app: express.Express, runtime: BrowserRuntime, sse?: SseHub): void {
  const shared = () => runtime.guards?.shared;
  app.get('/api/claims', async (_req, res) => { res.set('Cache-Control', 'no-store').json({ claims: await shared()?.holds() ?? [] }); });

  // take: it is the person's now, and tasks find it held. free: nobody holds it any more.
  app.post('/api/claims/:id/:verb', (req, res) => runAs(LOCAL_UI_ACTOR, () => {
    const { id, verb } = req.params, tab = /^tab-(\d+)$/.exec(id)?.[1];
    if (verb !== 'take' && verb !== 'free') { res.status(404).json({ error: 'Use take or free' }); return; }
    const done = tab ? verb === 'take' && runtime.setTabTakeover(Number(tab), true) : Boolean(verb === 'take' ? shared()?.work.take(id, 'user') : shared()?.work.release(id));
    if (!done) { res.status(tab && verb === 'free' ? 400 : 404).json({ error: tab && verb === 'free' ? 'This is input that is not saved, in a tab of the task. Take the tab over to finish or discard it.' : 'Nobody holds this any more.' }); return; }
    runtime.audit.record({ ...(tab ? { pageId: Number(tab) } : {}), action: 'tasks.claim', status: 'success', detail: { [verb]: id } });
    sse?.emit('summary', {});
    res.json({ ok: true, id, ...(tab ? { page: Number(tab), note: 'The tab is yours until you give it back.' } : {}) });
  }));
}
