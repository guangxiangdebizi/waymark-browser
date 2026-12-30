import { AsyncLocalStorage } from 'node:async_hooks';
import type { TypingSpeedTier } from '../../core/options.js';

/** The lanes an act held, as "tab+focus", and its waits in ms by lane, for the reply and the ledger (#182). */
export interface InputLock { lanes: string; waitedMs?: Partial<Record<'tab' | 'focus' | 'clipboard', number>> }

/** What one action spent on input, for its ledger entry. */
export interface InputMeter { pointerPaths: number; clicks: number; keystrokes: number; pastes: number; pacedMs: number; typingTier?: TypingSpeedTier; repaired?: boolean;
  /** Characters this action still has to type, over all its fields. */
  toType?: number;
  lock?: InputLock }
export const meters = new AsyncLocalStorage<InputMeter>();
export const newMeter = (): InputMeter => ({ pointerPaths: 0, clicks: 0, keystrokes: 0, pastes: 0, pacedMs: 0 });
