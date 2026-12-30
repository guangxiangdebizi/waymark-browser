import type { Frame, Page } from 'playwright-core';
import { bounded } from '../runtimeHelpers.js';
import { evalInRefWorld, REGISTRY_SOURCE } from './refWorld.js';
import { childFrames, framesNote } from './shownFrames.js';
import { TARGET_POOL_SOURCE } from './targetPool.js';
import type { TargetQuery } from './targetQuery.js';

/** One document answers this fast or is left out: the caller waits for an error message. */
const ANSWER_MS = 1000;

export interface Elsewhere { frame: number; found: number; ref?: string }

/**
 * Where else a query matches that found nothing in the document it was asked of (#436). A snapshot lists the page and its
 * frames together, so an agent that names what it has just read there cannot know that it has to name the frame as well.
 * It is only told: a frame may be an advertisement with a button of the same name.
 */
export async function foundElsewhere(page: Page, query: TargetQuery, asked: Frame): Promise<{ places: Elsewhere[]; note: string }> {
  if (page.frames().length < 2) return { places: [], note: '' };
  const { list, silent, left } = await childFrames(page, false).catch(() => ({ list: [], silent: [] as number[], left: 0 }));
  const others = [{ frame: 0, at: page.mainFrame() }, ...list].filter(({ at }) => at !== asked);
  // In the world of the refs, which also knows the names that the last snapshot gave.
  const look = `(() => {${REGISTRY_SOURCE} const pool = (${TARGET_POOL_SOURCE})(${JSON.stringify({ ...query, frame: undefined })}); return { found: pool.length, ref: pool.length === 1 ? registry.of.get(pool[0].el) : undefined }; })()`;
  const answers = await Promise.all(others.map(async ({ frame, at }) => ({ frame, ...await bounded(evalInRefWorld<{ found: number; ref?: string }>(at, look, ANSWER_MS), ANSWER_MS).catch(() => { silent.push(frame); return { found: 0 }; }) })));
  const places = answers.filter(({ found }) => found > 0) as Elsewhere[];
  return { places, note: [say(places), framesNote(silent.filter(frame => frame > 0), left)].filter(Boolean).join(' ') };
}

function say(places: Elsewhere[]): string {
  if (!places.length) return '';
  const [{ frame, found, ref }] = places;
  if (places.length > 1) return `It is in ${places.map(place => place.frame ? `frame ${place.frame}` : 'the page itself').join(' and in ')}: say which one with "frame" (0 is the page itself).`;
  const how = frame ? `add "frame": ${frame}` : 'leave out "frame"';
  return `${found > 1 ? `${found} are` : 'It is'} in ${frame ? `frame ${frame}` : 'the page itself'}: ${how}${ref ? `, or use its ref ${ref}` : ''}.`;
}
