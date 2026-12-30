import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunConfig } from '../config.js';
import { writePlan } from '../plan.js';
import type { ArmId } from '../types.js';
import { makeLock, type SiteLock } from '../webarena/lock.js';
import { loadPinnedManifest, WEBARENA_RELEASE } from '../webarena/pin.js';
import { parseRawManifest } from '../webarena/rawManifest.js';
// @ts-expect-error a plain script: the same file is run as the substitute docker CLI
import { addImage, calls, containers, images, setFaults } from './substitute/docker.mjs';

/**
 * Shared set-up of the WebArena live tests: a substitute engine (test/substitute/docker.mjs) with one Postmill-like
 * image, a site lock made through the real lock code, and run directories. Nothing here is the real benchmark site.
 */

export const engineOf = (root: string) => ({ command: [process.execPath, join(import.meta.dirname, 'substitute', 'docker.mjs'), root], context: 'desktop-linux' });
export const engineCalls = (root: string) => calls(root) as string[][];
export const running = (root: string) => containers(root) as Array<{ Id: string; Config: { Labels: Record<string, string> } }>;
export const engineImages = (root: string) => images(root) as Array<{ id: string; labels: Record<string, string> | null }>;
export const engineFaults = (root: string, faults: Record<string, unknown>) => setFaults(root, faults) as void;

const post = (id: number, forum: string, author: string, day: number, extra: object = {}) => ({ id, forum, author, title: `Post ${id} in ${forum}`, body: `Body of ${id}`, created_at: `2023-02-${String(day).padStart(2, '0')}T00:00:00`, ranking: 1000 + id, ...extra });

/** The initial data of the substitute site: enough for tasks #27, #399, #595 (and their templates) and their near misses. */
export function siteState(patch: object = {}): Record<string, unknown> {
  return {
    boot_probes: 2,
    users: [{ id: 1, username: 'MarvelsGrantMan136', password: 'test1234', biography: null }, { id: 2, username: 'alice', password: 'x', biography: 'Alice' }, { id: 3, username: 'bob', password: 'x', biography: null }],
    forums: [{ id: 1, name: 'space' }, { id: 2, name: 'spacex' }, { id: 3, name: 'Showerthoughts' }, { id: 4, name: 'books' }, { id: 5, name: 'pics' }],
    submissions: [
      ...Array.from({ length: 27 }, (_, i) => post(100 + i, 'space', i % 2 ? 'alice' : 'bob', 1 + (i % 27))), post(99, 'space', 'alice', 28, { ranking: 1 }),
      post(200, 'spacex', 'bob', 3), post(300, 'Showerthoughts', 'alice', 1), post(301, 'Showerthoughts', 'bob', 9, { featured: true }), post(17445, 'books', 'alice', 2), post(59396, 'books', 'bob', 4)
    ],
    // As on the real site (#27's reference answer is 0): the latest Showerthoughts author has no negative comment, others do.
    comments: [
      { id: 1, submission_id: 100, author: 'bob', body: 'fine', net_score: 5 }, { id: 2, submission_id: 101, author: 'bob', body: 'even', net_score: 0 },
      { id: 3, submission_id: 101, author: 'alice', body: 'low', net_score: -9 }, { id: 4, submission_id: 100, author: 'bob', body: 'gone', net_score: -2, deleted: true }
    ],
    subscriptions: [{ id: '00000000-0000-4000-8000-000000000100', username: 'MarvelsGrantMan136', forum: 'books' }],
    log: null, seq: 0, ...patch
  };
}

export const pilotTasks = () => parseRawManifest(loadPinnedManifest()).filter(t => [27, 399, 595].includes(t.task_id));

export interface TestSites { root: string; dir: string; lock: SiteLock; lockPath: string; config: (patch?: Partial<RunConfig>) => Record<string, unknown> }

/** An engine with one image and a lock for the pilot tasks (two real rounds on fresh copies). */
export async function testSites(name: string, patch: object = {}): Promise<TestSites> {
  const dir = mkdtempSync(join(tmpdir(), `wm-abl-wa-${name}-`)), root = join(dir, 'engine');
  mkdirSync(root);
  const image_id = addImage(root, siteState(patch)) as string;
  const lock = await makeLock({ sites: { reddit: { image_id, source: 'substitute site of the tests', archive_sha256: null, data_path: null } }, engine: engineOf(root), tasks: pilotTasks() });
  const lockPath = join(dir, 'lock.json');
  writeFileSync(lockPath, JSON.stringify(lock));
  return {
    root, dir, lock, lockPath,
    config: (extra = {}) => ({
      executor: 'sim', adapter: 'webarena', providers: { scripted: { kind: 'scripted' } }, prices: join(import.meta.dirname, '..', 'prices', 'scripted-test.json'),
      webarena: { lock: lockPath, engine: engineOf(root), official: 'off' }, ...extra
    })
  };
}

export function webarenaPlan(dir: string, tasks: string[], arms: ArmId[], seed = 'wa', reps = 1, models = ['scripted']): string {
  writePlan(dir, { study: 'wa-test', release: WEBARENA_RELEASE, benchmark: 'webarena', tasks: tasks.map(id => ({ id })), arms, reps, models, seed });
  return dir;
}
