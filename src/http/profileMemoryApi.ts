import type { Express, Response } from 'express';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import { errorPayload, WaymarkError } from '../errors.js';
import type { ProfileMemory } from '../tasks/ProfileMemory.js';

/** What a person sees and changes of a profile's memory; an agent does the same with the MCP tool `profiles`. */
export function attachProfileMemoryApi(app: Express, memory: ProfileMemory): void {
  const answer = (res: Response, work: () => unknown) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(runAs(LOCAL_UI_ACTOR, work)); }
    catch (error) {
      const known = error instanceof WaymarkError, denied = known && error.code === 'ACCESS_DENIED';
      res.status(denied ? 403 : known ? error.code === 'CONFLICT' ? 409 : 400 : 500).json(known ? errorPayload(error) : { error: 'The memory of this profile could not be read or written. Nothing was changed.' });
    }
  };
  app.get('/api/profiles/:name/memory', (req, res) => answer(res, () => memory.read(req.params.name)));
  app.patch('/api/profiles/:name/memory', (req, res) => answer(res, () => memory.remember(req.params.name, req.body)));
  app.delete('/api/profiles/:name/memory', (req, res) => answer(res, () => memory.forget(req.params.name)));
}
