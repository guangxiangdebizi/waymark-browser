import type { TypingStep } from './options.js';

/**
 * What a planner hands to an executor (#202). A planner decides where and when; it knows no page and no channel. An
 * executor delivers that and changes nothing about it. This file holds types only (`npm run lint:arch`).
 */
export type Point = { x: number; y: number };
/** dt follows the point. Drag waits for browser acknowledgement before dt. */
export type TimedPoint = Point & { dt: number; restMs?: number };

/** A mouse. `drag` and `nudge` are moves with the button held. Delivered by CdpExecutor.ts. */
export type PointerPlan = { kind: 'pointer'; mode: 'move' | 'drag' | 'plugin' | 'nudge'; points: TimedPoint[] };
/** One finger: down at the first point, along the others, then up, or taken back so that nothing is activated. TouchExecutor.ts. */
export type ContactPlan = { kind: 'contact'; points: TimedPoint[]; end: 'lift' | 'cancel' };
export type KeysPlan = { kind: 'keys'; steps: TypingStep[] };
export type WaitPlan = { kind: 'wait'; ms: number };
export type InputPlan = PointerPlan | ContactPlan | KeysPlan | WaitPlan;
