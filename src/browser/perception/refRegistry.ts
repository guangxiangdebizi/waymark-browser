import type { Page } from 'playwright-core';
import { evalInIsolatedWorld } from './isolatedTarget.js';

/**
 * Which number a ref gets (#74). Numbers are handed out per tab by RefNumbers, never by a document, so no document can
 * start again at e1. Which element a ref means is kept in the document's own world, see refWorld.ts.
 */

/**
 * The last number is also kept with the document, in the world that a later runtime finds again by its name. A runtime
 * that takes over the tabs of an earlier one goes on after them: a ref from before means nothing then, and never
 * another element.
 */
const LAST = 'globalThis[Symbol.for("waymark.last")]';
export const keptNumber = (page: Page): Promise<number> => evalInIsolatedWorld<number>(page, undefined, `${LAST} || 0`).then(({ result }) => result, () => 0);
export const keepNumber = (page: Page, last: number): Promise<unknown> => evalInIsolatedWorld(page, undefined, `${LAST} = ${last}`).catch(() => undefined);

/** Numbers set aside for a document that is being numbered. A page has far fewer interactive elements. */
const BLOCK = 10_000;

/**
 * The ref numbers of each tab: they only go up, across navigations, frames and parking, for the life of the runtime.
 * A document is given the last number and answers with the last one it used. Until it answers, a block stays reserved:
 * a document that hangs may still run the script later, and must not hand out what another one was given meanwhile.
 */
export class RefNumbers {
  private readonly last = new Map<number, number>();

  has(pageId: number): boolean { return this.last.has(pageId); }
  raise(pageId: number, to: number): void { this.last.set(pageId, Math.max(this.last.get(pageId) ?? 0, to)); }
  forget(pageId: number): void { this.last.delete(pageId); }

  async hand<T extends { seq: number }>(pageId: number, number: (after: number) => Promise<T>): Promise<T> {
    const after = this.last.get(pageId) ?? 0, reserved = after + BLOCK;
    this.last.set(pageId, reserved);
    const answer = await number(after);
    if (this.last.get(pageId) === reserved) this.last.set(pageId, Math.max(after, answer.seq));
    return answer;
  }
}
