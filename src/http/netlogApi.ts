import type { Express, Request } from 'express';
import { z } from 'zod';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { RECORD_ACTIONS, type Reader, type RecordArgs } from '../browser/netlog/recordActions.js';
import { currentPrincipal } from '../core/auth/access.js';
import { errorPayload, usage, WaymarkError } from '../errors.js';
import { timelineOf } from '../tasks/api.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import { callerOf, isAgent, ownerOf, sharedKey } from './caller.js';

const stepsSchema = z.object({ action: z.literal('steps'), task: z.string(), step: z.string().optional(), steps: z.array(z.string()).optional() });

/**
 * The network record for the command line: the same actions and answers as the MCP tool `audit` (docs/network-record.md).
 * And for the page of a task (b79): `steps` says how many requests its steps set off, and all of those of one `step`.
 */
export function attachNetlogApi(app: Express, runtime: BrowserRuntime, tasks: Pick<TaskStore, 'get' | 'forSession'>): void {
  /** A token is no person, and its task is not looked for: whoever holds one says freely which session it is. */
  const readerOf = (req: Request): Reader => {
    const principal = currentPrincipal();
    if (principal?.kind === 'token') return {};
    return isAgent(callerOf(req)) ? { task: tasks.forSession(sharedKey(req, ownerOf(principal)))?.id } : 'person';
  };
  const ofTask = async (body: unknown, reader: Reader) => {
    const { task: id, step, steps } = stepsSchema.parse(body), task = tasks.get(id);
    if (!task) throw usage(`There is no task ${JSON.stringify(id)}.`);
    return await runtime.requestsOfTask(await timelineOf(runtime, task), { task: id, step, steps }, reader);
  };
  app.post('/api/requests', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const args = req.body as RecordArgs, steps = req.body?.action === 'steps';
    if (steps && !stepsSchema.safeParse(req.body).success) { res.status(400).json({ error: 'steps needs task, the id of one, and step or steps, ids of its steps.', code: 'USAGE' }); return; }
    if (!steps && !RECORD_ACTIONS.includes(args?.action)) { res.status(400).json({ error: `action is one of ${RECORD_ACTIONS.join(', ')}`, code: 'USAGE' }); return; }
    try { res.json(await (steps ? ofTask(req.body, readerOf(req)) : runtime.record(args, readerOf(req)))); }
    catch (error) {
      const known = error instanceof WaymarkError || error instanceof Error && error.name === 'ProfileConfigError';
      res.status(known ? 400 : 500).json(known ? errorPayload(error) : { error: 'The network record could not be read.' });
    }
  });
}
