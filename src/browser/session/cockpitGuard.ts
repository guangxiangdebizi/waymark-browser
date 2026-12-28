import { currentActor, type Actor } from '../../audit/Actor.js';
import { WaymarkError } from '../../errors.js';
import type { AppConfig } from '../../types.js';

/**
 * Callers that act for an agent, or like one: a workflow module that a schedule runs is the user's code, not Waymark's.
 * The person (cockpit, desktop shell) and Waymark itself (internal) are not agents.
 */
const AGENT_TRANSPORTS: ReadonlySet<Actor['transport']> = new Set(['mcp-http', 'mcp-session', 'cli', 'http-api', 'schedule']);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0']);

/**
 * Waymark's own pages (console, settings, safety mode, schedules) are the person's controls. An agent that could open
 * or write to them could switch its own safety gate off, so agent writes and agent navigation never reach that origin,
 * under any loopback alias of the listener. Reading stays allowed: it changes nothing.
 */
export function isAgentActor(actor: Actor | undefined = currentActor()): actor is Actor {
  return Boolean(actor && AGENT_TRANSPORTS.has(actor.transport));
}

export function isCockpitUrl(config: Pick<AppConfig, 'server'>, raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (port !== String(config.server.port)) return false;
  const host = url.hostname.toLowerCase();
  return host === String(config.server.host).toLowerCase() || LOOPBACK.has(host);
}

export function assertAgentOffCockpit(config: Pick<AppConfig, 'server'>, url: string, actor: Actor | undefined = currentActor()): void {
  if (!isAgentActor(actor) || !isCockpitUrl(config, url)) return;
  throw new WaymarkError('ACTION_DENIED', 'Agents cannot open or change Waymark\'s own pages. Settings, safety mode and schedules are changed by the person in the Waymark window.', { url });
}
