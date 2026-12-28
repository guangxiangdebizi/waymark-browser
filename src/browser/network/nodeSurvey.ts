import type { ReadEcho } from './egress.js';
import { GEO_ECHO_URLS, parseGeoEcho, parseTrace, TRACE_URL } from './egressGeo.js';
import type { NodeExits } from './exits.js';
import type { Core } from './mihomo.js';
import type { PoolNode } from './subscriptions.js';

/**
 * Where the nodes really leave (#323). A name is what somebody wrote: on a list for everybody every third one names the
 * wrong country, and a hundred nodes lead to forty addresses. So each node that answers is asked once a day, through the
 * core and before a profile needs it, on ports of its own: listeners that no profile uses and that are shut in between.
 */

/** Eight at a time: a hundred nodes take half a minute, and no router notices. */
export const SURVEY_PORTS = 8;
export const surveyName = (index: number) => `survey-${index}`;
const FRESH_MS = 86_400_000;

/** Cloudflare first: the check of a node has just gone there, and a shared exit has often used up what the others give an address. */
async function ask(read: ReadEcho): Promise<{ ip: string; country?: string } | null> {
  const first = await read(TRACE_URL).then(parseTrace, () => null);
  if (first?.country) return first;
  for (const url of GEO_ECHO_URLS) {
    const side = await read(url).then(parseGeoEcho, () => null);
    if (side) return side;
  }
  return first;
}

/** The nodes whose exit nobody has seen for a day. */
export const unseen = (nodes: PoolNode[], exits: NodeExits, now = Date.now()) => nodes.filter(node => !(now - (exits.of(node.id)?.at ?? -Infinity) < FRESH_MS));

/** Asks each of the nodes, as long as it is wanted, and notes what was found. Returns of how many the exit is known now. `over`: the core is no longer the one in use. */
export async function survey(nodes: PoolNode[], core: Core, readers: ReadEcho[], exits: NodeExits, over: () => boolean, wanted: () => boolean = () => true): Promise<number> {
  const queue = [...nodes], found: Array<{ node: string; ip: string; country?: string }> = [];
  await Promise.all(readers.map(async (read, index) => {
    const point = async (name: string) => (await core.request(`/proxies/${surveyName(index)}`, { name }).catch(() => undefined))?.ok ?? false;
    for (let node = queue.shift(); node && !over() && wanted(); node = queue.shift()) {
      if (!await point(node.id)) continue;
      const side = await ask(read);
      if (side) found.push({ node: node.id, ...side });
    }
    if (!over()) await point('REJECT');
  }));
  if (!over()) exits.note(found);
  return found.length;
}
