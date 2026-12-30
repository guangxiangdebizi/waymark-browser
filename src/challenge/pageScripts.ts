import { existsSync, readFileSync } from 'node:fs';
import { besideField, checkPicture, pictureName, relatedField, visibleSurface } from './surface.js';
import { CODE_FIELD, EVERY_PICTURE, HUMAN_BOX, IN_ORDER, PROVING, PULL, PUZZLE, READ_PICTURE, SIGNAL, SPOKEN, STRONG_SIGNAL, WAIT } from './words.js';

/** Plain browser scripts, loaded as they stand: regular expressions stay in JavaScript, and tsx adds no helpers that a page does not have (#30). */
function source(name: string): string {
  const local = new URL(`./${name}`, import.meta.url), url = existsSync(local) ? local : new URL(`../../src/challenge/${name}`, import.meta.url);
  // Every frame gets the whole text at every look, so the comments stay here.
  return readFileSync(url, 'utf8').replace(/^\s*(?:\/\/|\/\*\*|\*).*$/gm, '').replace(/^\s+/gm, '').trim().replace(/;+$/, '');
}

const WORDS = { signal: SIGNAL, strong: STRONG_SIGNAL, wait: WAIT, proving: PROVING, puzzle: PUZZLE, pull: PULL, order: IN_ORDER, read: READ_PICTURE, every: EVERY_PICTURE, human: HUMAN_BOX, code: CODE_FIELD, spoken: SPOKEN };
const PARTS = `const besideField = ${besideField.toString()}, visible = ${visibleSurface.toString()}, related = ${relatedField.toString()}, pictureName = ${pictureName.toString()}, pictured = ${checkPicture.toString()};
  const page = (${source('checkParts.js')})(${JSON.stringify(WORDS)}, visible, besideField, related);`;

/** One look at a document: both scripts find the parts of a check in the same way. */
export const pageScript = (name: string, options: unknown): string => `(() => {
  ${PARTS}
  return (${source(name)})(${JSON.stringify(options)}, page, visible, besideField, related, pictured, pictureName);
})()`;
