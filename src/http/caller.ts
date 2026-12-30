import type { Request } from 'express';
import { currentActor, identify, jobName, LOCAL_UI_ACTOR, type Actor } from '../audit/Actor.js';
import type { Principal } from '../core/auth/policy.js';

/**
 * Who sent a request to the HTTP API: the person at the console, an agent or a person at a terminal through the command
 * line, or a program that did not say. A token's name was put there before (accessControl.ts). Like every identity here
 * it is what the caller says of itself.
 */
export function callerOf(req: Request): Actor {
  const known = currentActor();
  if (known) return known;
  if (req.get('x-waymark-local-settings') === 'console') return LOCAL_UI_ACTOR;
  const actor = identify({ headers: req.headers });
  return actor.transport === 'cli' ? actor : { ...actor, transport: 'http-api' };
}

/** Whether an agent sent it, as far as it says so. A person at a terminal goes by the name the command line gives them there (`tty`), and a program that says nothing is taken for the person's own. */
export const isAgent = ({ agent, source }: Actor): boolean => source !== 'tty' && source !== 'local-ui' && agent !== 'unknown' && agent !== 'waymark-cli';

/** Empty for a program without a token, whose sessions are kept as before. */
export const ownerOf = (principal: Principal | undefined): string => !principal || principal.kind === 'local' ? '' : principal.tokenId ?? principal.kind;
export const jobKey = (req: Request, owner: string): string | undefined => { const name = jobName(req.headers, req.query); return name && `job:${owner}:${name}`; };
/** The name under which calls without an MCP session share a task: their job, or the session the command line gives. The caller chooses it, so one token cannot name the session of another. */
export function sharedKey(req: Request, owner: string): string | undefined {
  const session = req.get('x-waymark-session')?.slice(0, 160);
  return jobKey(req, owner) ?? (req.get('x-waymark-client')?.startsWith('cli/') && session ? owner ? `cli:${owner}:${session}` : `cli:${session}` : undefined);
}
