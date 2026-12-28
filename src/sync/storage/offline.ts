import { WaymarkError } from '../../errors.js';

/** The storage cannot be reached or refuses. Nothing is known then: not "there is nothing there". */
export function offline(where: string, reason: string, data: Record<string, unknown> = {}): WaymarkError {
  return new WaymarkError('SYNC_OFFLINE', `The sync storage ${where} cannot be reached: ${reason}`, { where, ...data });
}
export const isOffline = (error: unknown): boolean => error instanceof WaymarkError && error.code === 'SYNC_OFFLINE';
