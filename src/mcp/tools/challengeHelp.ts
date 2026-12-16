import { z } from 'zod';
import type { ChallengeBroker } from '../../challenge/ChallengeBroker.js';
import { usage, WaymarkError } from '../../errors.js';
import type { ToolContext } from './context.js';

export function registerChallengeHelpTools({ server, runtime, wrap, tasks, help, desktop }: ToolContext, challenges: ChallengeBroker) {
  server.registerTool('request_human_help', {
    description: 'Ask the person at the Waymark window for help. This freezes automated writes to the selected tab.',
    inputSchema: { kind: z.enum(['login', 'captcha', 'approval', 'other']), reason: z.string().trim().min(1).max(1000), page: z.number().int().positive().optional() }
  }, wrap('request_human_help', async (args, actor) => {
    if (!desktop) throw new WaymarkError('HUMAN_TAKEOVER', 'Server mode has no takeover window.');
    if (!actor.taskId || !help) throw usage('Connect to a task first.');
    let page = args.page ?? tasks?.page(actor.taskId);
    if (args.page !== undefined) await runtime.getPage(args.page);
    else if (page !== undefined && !await runtime.getPage(page).catch(() => undefined)) page = undefined;
    return help.request(actor.taskId, { ...args, page });
  }));

  server.registerTool('await_human_help', {
    description: 'Wait for a request from your task to be resolved or cancelled (up to 60 seconds). Resolved means control was returned, not that sign-in succeeded. If accountCheck is required the host must verify the account before automating more writes.',
    inputSchema: { id: z.string(), timeoutMs: z.number().int().min(0).max(60000).optional() }
  }, wrap('await_human_help', async ({ id, timeoutMs }, actor, extra) => {
    if (!help) throw usage('No human help service.');
    const request = await help.wait(id, actor.taskId, timeoutMs, extra?.signal);
    return request.status === 'claimed' ? { ...request, status: 'pending' } : request;
  }));

  server.registerTool('challenge', {
    description: 'Inspect or advance an asynchronous OCR -> AI recovery -> human recovery challenge job. Jobs are found after navigate and act, and before read, snapshot and act when the page changed. For ai_recovery_required: snapshot, solve the challenge with act, then ai_resolved (or ai_failed). A job closes by itself (resolved_unverified) when its signals leave the page or the tab leaves its origin.',
    inputSchema: { action: z.enum(['list', 'status', 'ai_failed', 'ai_resolved', 'human_start', 'cancel']), id: z.string().optional(), detail: z.string().max(1000).optional() }
  }, wrap('challenge', async args => {
    if (args.action === 'human_start' && desktop === false) {
      throw new WaymarkError('HUMAN_TAKEOVER', 'Server mode has no takeover window, so human_start cannot hand this challenge to a person. Start the desktop app with npm run app (or open the installed Waymark app), open this page there and call human_start again.', { mode: 'server', howToFix: 'npm run app', ...(args.id ? { id: args.id } : {}) });
    }
    if (tasks && args.action !== 'list' && args.action !== 'status') runtime.assertTaskTabWrite(challenges.get(args.id).pageId);
    return challenges.command(args.action, args.id, args.detail);
  }));
}
