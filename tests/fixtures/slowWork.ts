import { WaymarkError } from '../../src/errors.js';

/** Work for inThread() that keeps its thread busy without a pause, as reading a large folder does. */
export function hold(ms: number): string { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return `held ${ms}`; }
export function refuse(): never { throw new WaymarkError('USAGE', 'No.', { reason: 'test' }); }
