import type { ThumbnailPolicy } from '../../core/uiConfig.js';

/**
 * Whether a step of a tab gets its automatic screenshot (#21). Capturing and encoding run in the window's own process,
 * so with many tabs at work the hidden ones are thinned out; failures and the tab on screen always get theirs.
 */
export function wantsThumbnail(policy: ThumbnailPolicy, step: { failed: boolean; visible: boolean; busyTabs: number; sinceLastMs: number }): boolean {
  if (step.failed || policy === 'always') return true;
  if (policy === 'on-demand') return false;
  if (step.visible || step.busyTabs < 3) return true;
  return step.busyTabs < 6 && step.sinceLastMs >= 10_000;
}
