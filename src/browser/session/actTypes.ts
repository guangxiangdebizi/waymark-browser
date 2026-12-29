import type { DeadlineArgs } from '../../core/deadline.js';
import type { GuideShapeKind } from '../../core/guideTypes.js';
import type { PointerButton, TypingCadenceOptions, TypingSpeedTier } from '../../core/options.js';
import type { ExpectSpec } from '../Expect.js';
import type { PageRef } from '../PageRef.js';
import type { TargetQuery } from '../perception/isolatedTarget.js';

export interface ViewportPoint { x: number; y: number }

export type ActKind =
  | 'click' | 'fill' | 'press' | 'scroll' | 'hover'
  | 'paste' | 'copy' | 'select' | 'type' | 'drag' | 'guide';

/** Kinds that send the pointer to their target. The others read it, or work on it without pointing at it. */
export const POINTED: ReadonlySet<ActKind> = new Set(['click', 'hover', 'type', 'fill', 'paste']);

export type ActInput = TargetQuery & DeadlineArgs & {
  page?: PageRef;
  kind: ActKind;
  ref?: string;
  find?: TargetQuery;
  target?: TargetQuery;
  expect?: ExpectSpec;
  fields?: Array<{ ref: string; value: string }>;
  value?: string;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  to?: string | ViewportPoint;
  from?: ViewportPoint;
  dx?: number;
  dy?: number;
  /** click/hover: the exact point, in CSS pixels from the top left corner of the target. */
  offset?: ViewportPoint;
  /** Another name for offset. */
  position?: ViewportPoint;
  /** click/hover without a target: the exact viewport point. The safety gate assesses the element found there. */
  at?: ViewportPoint;
  /** click: the mouse button, left unless given. `right` opens the page's own context menu. */
  button?: PointerButton;
  /** How to answer an alert, confirm or prompt this action opens. Without it the action fails with UNEXPECTED_DIALOG (#103). */
  onDialog?: 'accept' | 'dismiss';
  /** The text for a prompt that `onDialog: "accept"` answers. */
  promptText?: string;
  /** false: do not look at the page again after the action, so the reply has no `changes` (#154). Default: the connection's. */
  changes?: boolean;
  speed?: TypingSpeedTier;
  typing?: Partial<TypingCadenceOptions>;
  caret?: 'end' | 'start' | 'keep';
  /** Optimistic snapshot lock: snapshotId or "last" (#skydive-essentials). */
  ifSnapshot?: string;
  /** Zero-side-effect dry-run preview: resolves target, evaluates safety gate & highlights without mutating the page. */
  dryRun?: boolean;
  /** Guide overlay shape when kind === 'guide': box | ring | arrow | label | clear. */
  shape?: GuideShapeKind;
  /** Optional accent color for guide annotation. */
  color?: string;
};

export type ActOn = ActInput & { page: number };
