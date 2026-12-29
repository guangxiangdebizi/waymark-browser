import type { BrowserWindow } from 'electron';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OffDesktop } from './offDesktop.js';
import type { SharedWindow } from './sharedWindow.js';

/** How the window of a start comes: in front, behind what the person works in, or only once somebody asks for it. */
export type StartWindow = 'front' | 'behind' | 'none';
const WAYS: readonly StartWindow[] = ['front', 'behind', 'none'];

/** What a restart leaves for the start after it, in the data folder: there was a window, and what closing it does. */
interface Left { closing: 'ends' | 'hides'; minimized: boolean }
const FILE = 'waymark-window.json';

function takeLeft(folder: string): Left | undefined {
  const file = join(folder, FILE);
  if (!existsSync(file)) return undefined;
  let left: Partial<Left> | null = null;
  try { left = JSON.parse(readFileSync(file, 'utf8')) as Partial<Left> | null; } catch { /* half written: there was a window */ }
  try { rmSync(file, { force: true }); } catch { /* it would come once more */ }
  return { closing: left?.closing === 'hides' ? 'hides' : 'ends', minimized: left?.minimized === true };
}

export interface WindowPresenceDeps {
  window(): BrowserWindow | undefined;
  /** The data folder. */
  folder: string;
  /** Left out where a window cannot be put away without its pages noticing: every start has its window there, and closing it ends Waymark. */
  away?: Pick<OffDesktop, 'put' | 'release'> & Partial<Pick<OffDesktop, 'minimized'>>;
  /** Left out for a Waymark that is on its own. */
  shared?: Pick<SharedWindow, 'fit' | 'keep' | 'take' | 'gone' | 'laterThan' | 'back'>;
  env?: Record<string, string | undefined>;
  /** A person has the window in front of them. */
  used?(): void;
  /** macOS: the program comes to the front, not only its window. */
  focusApp?(): void;
  /** Said to a person who puts the window away for the first time. */
  explain(): void;
  /** The window is away: what belongs to it goes along. */
  went?(): void;
}

/**
 * Whether the window is on the desktop (#338). Waymark works without it, and its pages do not notice. A start that no
 * person made (after sign-in, for an update, for a job) brings none, and it comes when somebody asks: a second start on
 * this data, a request for help, a tab chosen in the console. What began without a window does not end with it, so
 * closing that window puts it away and the work goes on. Where a person started Waymark, closing ends it.
 *
 * The Waymarks of a computer share one place on the desktop (sharedWindow.ts): when one of them comes, the one that was
 * there goes and works on.
 */
export class WindowPresence {
  /** How this start shows its window. */
  readonly start: StartWindow;
  /** Closing the window puts it away instead of ending Waymark. */
  readonly outlivesWindow: boolean;
  private readonly minimized: boolean;
  /** What is to come once there is a window: as this start wants it, until somebody asks for it or takes its place. */
  private next: StartWindow | undefined;
  private away = false;
  private quitting = false;
  get isQuitting(): boolean { return this.quitting; }
  private returning = false;
  private explained = false;

  constructor(private readonly d: WindowPresenceDeps) {
    const env = d.env ?? process.env, left = takeLeft(d.folder), own = WAYS.find(way => way === env.WAYMARK_START_WINDOW);
    const wanted = own ?? (env.WAYMARK_ROLLOUT_BACKGROUND !== '1' ? 'front' : left ? 'behind' : 'none');
    this.start = this.next = wanted === 'none' && !d.away ? 'behind' : wanted;
    this.outlivesWindow = Boolean(d.away) && (this.start === 'none' || (this.start === 'behind' && left?.closing === 'hides'));
    this.minimized = left?.minimized ?? false;
  }

  private get window(): BrowserWindow | undefined {
    const window = this.d.window();
    return window?.isDestroyed() ? undefined : window;
  }

  shown(): boolean {
    const { window } = this;
    return Boolean(window && !this.away && !this.d.away?.minimized && window.isVisible() && !window.isMinimized());
  }

  /** A minimised window has its button on the taskbar. */
  private onDesktop(): boolean { return this.shown() || Boolean(!this.away && (this.d.away?.minimized || this.window?.isMinimized())); }

  /** Once the window has something to show; one that nobody sees may begin at once, so that its pages are drawn from the first. */
  begin(): void {
    const { window, next } = this;
    this.next = undefined;
    if (!window || !next) return;
    if (next === 'front') { this.bringForward(); this.d.focusApp?.(); return; }
    if (next === 'none') { this.put(window); return; }
    this.d.shared?.fit(window);
    if (this.minimized) window.minimize(); else { window.showInactive(); this.d.shared?.keep(window); }
  }

  bringForward(): void {
    const { window } = this;
    if (!window) { this.next = 'front'; return; }
    // Also before it has something to show. That word never comes for a window that was minimised while it loaded.
    this.next = undefined;
    const there = this.onDesktop();
    this.d.away?.release(window);
    this.away = false;
    if (window.isMinimized()) window.restore();
    if (!there) this.d.shared?.fit(window);
    window.show();
    window.moveTop(); // where Windows lets no other program take the focus, the window is seen all the same
    window.focus();
    void this.d.shared?.take(window);
    this.d.used?.();
  }

  /**
   * The Waymark at `port` has had the window of this computer since `at`, so this one puts its own away and works on.
   * `back`: whose window comes again when the person closes that one. With two windows it would have been under it.
   */
  yields(at: number, port: number): { back?: number } {
    const { away, shared } = this.d;
    if (!away || !shared || shared.laterThan(at, port)) return {};
    if (this.next ? this.next === 'none' : !this.onDesktop()) return {};
    if (this.next) this.next = 'none'; else this.putAway(this.window!);
    return { back: shared.back(!this.outlivesWindow) };
  }

  private putAway(window: BrowserWindow): void {
    // A full-screen window that goes as it is keeps the taskbar away.
    if (window.isFullScreen()) { window.once('leave-full-screen', () => this.put(window)); window.setFullScreen(false); }
    else this.put(window);
  }

  private put(window: BrowserWindow): void {
    this.away = true; // before it goes: for a moment it is there for everybody but the person
    this.d.away?.put(window);
    this.d.went?.();
  }

  /** The person closes the window. True: it is put away and Waymark goes on. */
  close(event: { preventDefault(): void }): boolean {
    const { window } = this;
    if (this.quitting || !window) return false;
    this.d.shared?.gone();
    if (!this.outlivesWindow) return false;
    event.preventDefault();
    this.putAway(window);
    if (!this.explained) { this.explained = true; this.d.explain(); }
    return true;
  }

  /** From here on every window may close. */
  quits(): void {
    if (!this.quitting && !this.returning && this.onDesktop()) this.d.shared?.gone();
    this.quitting = true;
    // The one it belongs to would take it along when it ends.
    if (this.window) this.d.away?.release(this.window);
  }

  /** Whoever asked Waymark to close starts it again at once, so the window is to be there again if it is there now, or was about to come. */
  returns(): void {
    this.returning = true;
    const { next } = this;
    if (next ? next === 'none' : !this.onDesktop()) return;
    const minimized = next ? this.minimized : Boolean(this.d.away?.minimized || this.window!.isMinimized());
    try { writeFileSync(join(this.d.folder, FILE), JSON.stringify({ closing: this.outlivesWindow ? 'hides' : 'ends', minimized } satisfies Left)); } catch { /* it comes back without its window */ }
  }
}
