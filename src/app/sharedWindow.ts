import type { BrowserWindow } from 'electron';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { instancePorts, tellInstance, waymarkHome } from '../core/instances.js';

export interface Area { x: number; y: number; width: number; height: number }
/** Where a window is on the desktop: its place while it is not maximised, and whether it is. */
export interface Place extends Area { maximized: boolean }

const FILE = 'window.json';
/** So much of the title bar has to be on a screen for a person to get hold of the window. */
const GRIP = { width: 160, height: 24, bar: 40 };
/** A window that is dragged moves many times a second. */
const SETTLES_MS = 400;

const overlap = (from: number, length: number, start: number, size: number) => Math.min(from + length, start + size) - Math.max(from, start);

/** The place as it was kept, or in the middle of the first screen when the one it was on is gone. */
export function placeOn(areas: Area[], kept: Partial<Place> | undefined): Place | undefined {
  const { x, y, width, height } = kept ?? {};
  if (![x, y, width, height].every(value => Number.isFinite(value)) || !(width! > 0 && height! > 0)) return undefined;
  const place = { x: Math.round(x!), y: Math.round(y!), width: Math.round(width!), height: Math.round(height!), maximized: kept!.maximized === true };
  if (!areas.length || areas.some(area => overlap(place.x, place.width, area.x, area.width) >= GRIP.width && overlap(place.y, GRIP.bar, area.y, area.height) >= GRIP.height)) return place;
  const [area] = areas, size = { width: Math.min(place.width, area.width), height: Math.min(place.height, area.height) };
  return { ...place, ...size, x: area.x + Math.round((area.width - size.width) / 2), y: area.y + Math.round((area.height - size.height) / 2) };
}

/**
 * One window for all Waymarks of a computer (#338). Each is a program with a window of its own, but only the one that was
 * asked for last has it on the desktop, always at the same place, so that to a person it is one window that shows now
 * this Waymark and now that one. Whoever comes tells the others; they put their window away and go on working. The place
 * is in a file that all of them read. A Waymark that was started for a test or a trial has no part in this.
 */
export class SharedWindow {
  /** Since when this one has the window. */
  private since = 0;
  /** The Waymark whose window comes back when the person closes this one: closing would have ended it, too. */
  private before?: number;
  private timer?: ReturnType<typeof setTimeout>;

  /** `onScreen`: a person can see the windows of this process (offDesktop.ts). One that nobody sees takes the place of none. */
  constructor(private readonly d: { port: number; areas(): Area[]; onScreen(): Promise<boolean>; home?: string; tell?: typeof tellInstance }) {}

  private get home(): string { return this.d.home ?? waymarkHome(); }
  private tell(...message: Parameters<typeof tellInstance>) { return (this.d.tell ?? tellInstance)(...message); }
  private known(): number[] { const ports = instancePorts(this.home); return ports.includes(this.d.port) ? ports : []; }

  place(): Place | undefined {
    if (!this.known().length) return undefined;
    try { return placeOn(this.d.areas(), JSON.parse(readFileSync(join(this.home, FILE), 'utf8')) as Partial<Place>); } catch { return undefined; }
  }

  /** Puts a window that is about to be shown where the last one was. */
  fit(window: BrowserWindow): void {
    const place = this.place();
    if (!place) return;
    const { maximized, ...bounds } = place;
    if (window.isMaximized()) { if (maximized) return; window.unmaximize(); }
    window.setBounds(bounds);
    // On a screen with another scale the first one only takes it there, and Windows changes its size on the way.
    const { width, height } = window.getBounds();
    if (width !== bounds.width || height !== bounds.height) window.setBounds(bounds);
    if (maximized) window.maximize();
  }

  /** From now on the window is this one's. */
  async take(window: BrowserWindow): Promise<void> {
    // Before anything is waited for: a word of another one that comes in between is measured by it.
    const at = this.since = Math.max(Date.now(), this.since + 1);
    if (!await this.d.onScreen()) return;
    const others = this.known().filter(port => port !== this.d.port);
    this.keep(window);
    for (const port of others) void this.tell(port, '/api/window/yield', { at, port: this.d.port }).then(answer => {
      const back = answer?.back;
      if (this.since === at && typeof back === 'number' && others.includes(back)) this.before = back;
    });
  }

  /** Whether this one came forward later than the Waymark at `port` did, at `at`. */
  laterThan(at: number, port: number): boolean { return this.since > at || (this.since === at && this.d.port > port); }

  /** For the one that takes the place: who comes back when the person closes it there. */
  back(ends: boolean): number | undefined { return ends ? this.d.port : this.before; }

  /** The person closed the window here. */
  gone(): void {
    const { before } = this;
    this.before = undefined;
    if (before) void this.tell(before, '/api/window/show', {});
  }

  /** Where the window is now, for the next one that comes. */
  keep(window: BrowserWindow): void {
    if (window.isDestroyed() || !window.isVisible() || window.isMinimized() || window.isFullScreen() || !this.known().length) return;
    try { atomicWriteFileSync(join(this.home, FILE), `${JSON.stringify({ ...window.getNormalBounds(), maximized: window.isMaximized() } satisfies Place)}\n`); } catch { /* it comes where the last place was kept */ }
  }

  follow(window: BrowserWindow): void {
    const later = () => { clearTimeout(this.timer); this.timer = setTimeout(() => this.keep(window), SETTLES_MS); };
    for (const event of ['move', 'resize', 'maximize', 'unmaximize']) window.on(event as 'move', later);
    window.on('closed', () => clearTimeout(this.timer));
  }
}
