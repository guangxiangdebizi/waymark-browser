/**
 * The narrow door to a DevTools session (#105). Protocol logic is written against it, so navigation during a probe, a
 * frame that goes away and replies out of order can be tested offline with tests/helpers/FakeCdpPort.ts.
 */
export interface CdpSessionPort {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, listener: (payload: any) => void): unknown;
  off(event: string, listener: (payload: any) => void): unknown;
  detach(): Promise<void>;
}

/** Where a script runs apart from the page: the session that owns the frame, and the isolated world of its document. */
export interface FrameWorld { session: CdpSessionPort; frameId: string; worldId: number; token: string }

/** The parts of Playwright's Page and Frame that the pool needs. */
export interface PoolFrame { url(): string; name(): string; parentFrame(): PoolFrame | null; isDetached(): boolean }
export interface PoolPage<F extends PoolFrame = PoolFrame> {
  mainFrame(): F;
  frames(): F[];
  on(event: 'framenavigated' | 'framedetached', listener: (frame: F) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
}

export interface FramePoolPort<P extends PoolPage<F>, F extends PoolFrame> {
  /** The world of the frame's document; undefined when the browser has no DevTools or the frame cannot be told apart. */
  acquire(page: P, frame: F): Promise<FrameWorld | undefined>;
  invalidate(page: P, frame?: F): void;
}
