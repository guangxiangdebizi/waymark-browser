import assert from 'node:assert/strict';
import test from 'node:test';
import { layStrip } from '../src/app/strip.js';
import type { StripTab } from '../src/core/state/handoverRecord.js';

/** A window with the views of `shown` (page to shell id); the browsers that came through the update have the tabs `open`. */
async function lay(strip: StripTab[] | undefined, open: number[], shown: Record<number, number> = {}, broken: number[] = []) {
  const views = new Map(Object.entries(shown).map(([page, shell]) => [Number(page), shell])), did: string[] = [];
  let next = 100;
  const laid = await layStrip(strip, {
    unseen: () => open.filter(page => !views.has(page)), shellOf: page => views.get(page),
    mirror: async page => { if (broken.includes(page)) throw new Error('no view'); views.set(page, page * 10); },
    own: async path => path.startsWith('/home') ? next++ : undefined,
    arrange: async (order, front) => { did.push(`${order.join()} front ${front}`); }
  });
  return { laid, did: did.join() };
}

test('#496: the window has its tabs from left to right again, the one that was in front in front', async () => {
  // 5 is a tab of the window's own engine, which the workspace has opened already; 7 waits for its next use and has none.
  assert.deepEqual(await lay([{ path: '/home' }, { page: 3 }, { page: 5 }, { page: 7 }, { page: 2, front: true }, { path: '/home#/tabs' }], [2, 3], { 5: 55 }), { laid: true, did: '100,30,55,20,101 front 20' });
});

test('#496: a tab that cannot be shown costs no other its place, and one that the window did not show stays out of it', async () => {
  assert.deepEqual(await lay([{ page: 1, front: true }, { page: 2 }, { path: '/elsewhere' }, { page: 3 }, { page: 3 }], [1, 2, 3, 4], {}, [1]), { laid: true, did: '20,30 front undefined' });
});

test('#496: without a strip, as a server leaves its browsers, every open tab gets a place; without either there is nothing to lay', async () => {
  assert.deepEqual(await lay(undefined, [9, 4]), { laid: true, did: '40,90 front undefined' });
  assert.deepEqual(await lay(undefined, []), { laid: false, did: '' });
  assert.deepEqual(await lay([{ page: 1, front: true }], []), { laid: false, did: '' });
});
