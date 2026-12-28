import { readFileSync } from 'node:fs';
import type { Page } from 'playwright-core';
import { POINTER_BUTTONS, type CapabilityManifest, type PointerActor, type PointerInput, type TrajectoryModel, type TrajectoryPoint, type TrajectoryRequest } from '../../core/options.js';
import { clickPointer, movePointer } from './InputActor.js';

const manifest = (id: string, description: string): CapabilityManifest => ({ id, version: '0.1.0', kind: 'action', runtime: 'node', dataEgress: 'local-only', description });

/** What automation without any model does: the pointer is at the target at once. For comparison only (#199). */
export class JumpPointer implements PointerActor {
  readonly manifest = manifest('experiment.pointer.jump', 'Straight to the target in one move, for experiments.');
  readonly buttons = POINTER_BUTTONS;
  private readonly positions = new WeakMap<Page, { x: number; y: number }>();
  position(page: Page) { return this.positions.get(page); }
  place(page: Page, point: { x: number; y: number }): void { this.positions.set(page, point); }
  async invoke({ page, x, y, button }: PointerInput): Promise<void> { await clickPointer(page, x, y, 0, button); this.place(page, { x, y }); }
  async move({ page, x, y }: PointerInput): Promise<void> { await movePointer(page, x, y); this.place(page, { x, y }); }
}

/** One way of a person's hand from one point to another, with the milliseconds between its points. */
export interface Recording { points: Array<{ x: number; y: number; dt: number }> }

/** Replays what a person did (`waymark experiment record`), turned and stretched to fit the way there is to go. */
export class ReplayModel implements TrajectoryModel {
  readonly manifest = manifest('experiment.pointer.replay', 'Recorded pointer movement of a person, for experiments.');
  private readonly recordings: Recording[];

  constructor(recordings: Recording[]) {
    this.recordings = recordings.filter(({ points }) => points.length > 2 && length(points) > 20);
    if (!this.recordings.length) throw new Error('There is no usable recording: record some with `waymark experiment record`.');
  }
  static from(file: string): ReplayModel { return new ReplayModel(JSON.parse(readFileSync(file, 'utf8')) as Recording[]); }

  trajectory({ from, to }: TrajectoryRequest): TrajectoryPoint[] {
    const way = Math.hypot(to.x - from.x, to.y - from.y);
    // The closest in length needs the least stretching; chance picks among those.
    const near = [...this.recordings].sort((a, b) => Math.abs(Math.log(length(a.points) / (way || 1))) - Math.abs(Math.log(length(b.points) / (way || 1)))).slice(0, 5);
    const { points } = near[Math.floor(Math.random() * near.length)], [first, last] = [points[0], points.at(-1)!];
    const scale = way / length(points), turn = Math.atan2(to.y - from.y, to.x - from.x) - Math.atan2(last.y - first.y, last.x - first.x);
    return points.slice(1).map(({ x, y, dt }) => {
      const dx = (x - first.x) * scale, dy = (y - first.y) * scale;
      return { x: from.x + dx * Math.cos(turn) - dy * Math.sin(turn), y: from.y + dx * Math.sin(turn) + dy * Math.cos(turn), dt };
    });
  }
  pressMs(): number { return 60; }
}
const length = (points: Recording['points']): number => Math.hypot(points.at(-1)!.x - points[0].x, points.at(-1)!.y - points[0].y);
