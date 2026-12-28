import type { Request } from 'express';
import { currentActor, identify, LOCAL_UI_ACTOR, type Actor } from '../audit/Actor.js';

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
