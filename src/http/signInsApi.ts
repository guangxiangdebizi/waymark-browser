import type express from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { notAPerson } from './safetyApi.js';

const VERBS = ['pause', 'resume', 'choose', 'rename', 'remove'] as const;

/**
 * Saved sign-ins (#59) for the person who owns them: the settings, and a list with accounts shown in part. Nothing here
 * returns a password, and an AI changes nothing here: it would set its own limits.
 */
export function attachSignInsApi(app: express.Express, runtime: BrowserRuntime): void {
  const person = (work: (req: express.Request, res: express.Response) => Promise<unknown> | unknown): express.RequestHandler => (req, res) => void runAs(LOCAL_UI_ACTOR, async () => {
    res.set('Cache-Control', 'no-store');
    const refusal = req.method === 'GET' ? undefined : notAPerson(req);
    if (refusal) { res.status(403).json({ error: refusal, code: 'ACCESS_DENIED' }); return; }
    try { res.json(await work(req, res)); }
    catch (error) {
      const reason = error instanceof Error ? error.message : '';
      if (reason === 'LOGIN_VAULT_UNAVAILABLE') res.status(503).json({ error: 'The secret store of this computer cannot open the saved sign-ins now.', code: 'SECRET_STORE_UNAVAILABLE' });
      else if (reason === 'LOGIN_VAULT_UNKNOWN') res.status(404).json({ error: 'There is no such saved sign-in any more.' });
      else if (reason === 'LOGIN_NAME') res.status(400).json({ error: 'account is the whole name you sign in with on that site, up to 512 characters in one line.' });
      else res.status(400).json({ error: 'Use enabled and autoSave with true or false, and approval with "auto" or "ask".' });
    }
  });
  const listed = async () => {
    const { settings, available, accounts } = await runtime.signIns.list();
    return { ...settings, available, accounts };
  };
  app.get('/api/sign-ins', person(listed));
  // The same settings under the address that the command line of earlier releases knows.
  for (const path of ['/api/sign-ins', '/api/login-settings']) app.post(path, person(req => runtime.signIns.settings(req.body)));
  app.get('/api/login-settings', person(() => runtime.signIns.settings()));
  app.post('/api/sign-ins/:id/:verb', (req, res, next) => {
    const verb = VERBS.find(item => item === req.params.verb);
    if (!verb) { res.status(404).json({ error: `Use ${VERBS.join(', ')}` }); return; }
    person(async () => { await runtime.signIns.edit(req.params.id, verb, (req.body as { account?: unknown } | undefined)?.account); return await listed(); })(req, res, next);
  });
}
